import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { getEnvApiKey } from "../env-api-key";
import type { AuthCredential, OAuthCredential, SessionRestrictionLease, SessionsApi } from "./types";
import type { AuthCredentialStore } from "./store";
import type { CredentialPool } from "./pool";
import type { KeyOverrides } from "./cascade";
import { resolveCredentialIdentityKey, SqliteAuthCredentialStore } from "./sqlite-credential-store";

/** Prefix for persisted session-to-credential affinity. */
export const SESSION_STICKY_CACHE_PREFIX = "session:sticky:";
const CODEX = "openai-codex";
const CODEX_RESET_KEY = `session:reset:${CODEX}`;

function protectsExplicitPins(provider: string): boolean {
	return provider === CODEX || provider === "anthropic";
}

/** Persisted sticky rows live this long past their last use. */
const SESSION_STICKY_TTL_SEC = 30 * 24 * 60 * 60;
/**
 * Same-credential re-records rewrite the persisted row at most this often. The
 * in-memory sticky stays exact; only the copy other processes resume from lags.
 */
const SESSION_STICKY_PERSIST_INTERVAL_MS = 60_000;
/**
 * In-memory pins kept per provider. Long-lived gateways mint a session id per
 * conversation; evicted sessions resume from their persisted sticky row.
 */
const SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER = 256;

/** What this process last wrote (or read) for one persisted sticky row. */
type PersistedSticky = {
	type: AuthCredential["type"];
	credentialId: number;
	explicit: boolean;
	pinGeneration?: string;
	lastUsedAtMs: number;
	/** CUELO: exact summon label stored in the row; a label-only change must rewrite the row. */
	exactLabel: string | undefined;
};

/** A session's pinned credential (resolved index + durable row id). */
export type SessionCredential = {
	type: AuthCredential["type"];
	index: number;
	credentialId?: number;
	lastUsedAtMs?: number;
	/** Set only by the public user-facing pin API; automatic warm affinity leaves it absent. */
	explicit?: true;
	/** Identifies one explicit pin: a new pin mints it, re-recording the pinned credential keeps it. */
	readonly pinGeneration?: string;
	/** Ordinary Codex pins are valid only in the generation in which they were selected. */
	readonly resetGeneration?: string;
	/** Validated character-summon label. The pinned account IS the identity, so
	 *  selection, usage marking, and auth retry never route this session to a
	 *  sibling. Set only through `pin(..., { exactLabel })`. */
	exactLabel?: string;
};

/** One installed restriction: the allowed OAuth identity keys and the lease that lifts it. */
type SessionRestriction = { readonly allowed: ReadonlySet<string>; readonly lease: SessionRestrictionLease };

/**
 * Provider → session id → installed restriction. Owned by `AuthStorage` so
 * restrictions outlive store replacement, which rebuilds every store-bound
 * module (pins included) around the same identities.
 */
export type SessionRestrictions = Map<string, Map<string, SessionRestriction>>;

/** Session → credential affinity (pins), persisted in the store cache. */
export class SessionAffinity implements SessionsApi {
	/** Tracks the last used credential per provider for a session (used for rate-limit switching). */
	#sessionLastCredential: Map<string, LRUCache<string, SessionCredential>> = new Map();
	/** Persisted sticky rows per provider, keyed by session id, so unchanged re-records skip the write. */
	#persistedSticky: Map<string, LRUCache<string, PersistedSticky>> = new Map();
	#store: AuthCredentialStore;
	#pool: CredentialPool;
	#overrides: KeyOverrides;
	#restrictions: SessionRestrictions;
	/** False: pins stay in memory and stored rows are only read (see `AuthStorageOptions.persistSessionPins`). */
	#persist: boolean;
	/** A side session can discard its own pins, but must not modify the owner's rows. */
	#ignoreSavedCodexPins = false;
	#unverifiedCodexReset?: string;

	constructor(
		store: AuthCredentialStore,
		pool: CredentialPool,
		overrides: KeyOverrides,
		restrictions: SessionRestrictions,
		options: { persist?: boolean } = {},
	) {
		this.#store = store;
		this.#pool = pool;
		this.#overrides = overrides;
		this.#restrictions = restrictions;
		this.#persist = options.persist !== false;
	}

	restrict(provider: string, sessionId: string, identityKeys: readonly string[]): SessionRestrictionLease {
		if (!provider || !sessionId) throw new Error("sessions.restrict requires a provider and a session id");
		const lease = Symbol("sessions.restrict");
		const sessions = this.#restrictions.get(provider) ?? new Map<string, SessionRestriction>();
		sessions.set(sessionId, { allowed: new Set(identityKeys), lease });
		this.#restrictions.set(provider, sessions);
		return lease;
	}

	unrestrict(provider: string, sessionId: string, lease: SessionRestrictionLease): void {
		const sessions = this.#restrictions.get(provider);
		if (sessions?.get(sessionId)?.lease !== lease) return;
		sessions.delete(sessionId);
		if (sessions.size === 0) this.#restrictions.delete(provider);
	}

	/** True when {@link restrict} limits `sessionId` for `provider`. */
	isRestricted(provider: string, sessionId: string | undefined): boolean {
		return sessionId !== undefined && this.#restrictions.get(provider)?.has(sessionId) === true;
	}

	/**
	 * True when `credential` may serve `sessionId`: always for an unrestricted
	 * session, otherwise only an OAuth credential whose identity key is allowed.
	 */
	allows(provider: string, sessionId: string | undefined, credential: AuthCredential): boolean {
		const allowed = sessionId === undefined ? undefined : this.#restrictions.get(provider)?.get(sessionId)?.allowed;
		if (allowed === undefined) return true;
		if (credential.type !== "oauth") return false;
		const identityKey = resolveCredentialIdentityKey(provider, credential);
		return identityKey !== null && allowed.has(identityKey);
	}

	/** Whether the stored row at `index` may serve `sessionId` (see {@link allows}). */
	#permits(provider: string, sessionId: string, index: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const credential = this.#pool.credentials(provider)[index];
		return credential !== undefined && this.allows(provider, sessionId, credential);
	}

	permits(provider: string, sessionId: string, credentialId: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const entry = this.#pool.entries(provider).find(candidate => candidate.id === credentialId);
		return entry !== undefined && this.allows(provider, sessionId, entry.credential);
	}

	/** Bounded per-provider session map, created on first use. */
	static #sessionsFor<V>(maps: Map<string, LRUCache<string, V>>, provider: string): LRUCache<string, V> {
		let sessions = maps.get(provider);
		if (!sessions) {
			sessions = new LRUCache<string, V>({ max: SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER });
			maps.set(provider, sessions);
		}
		return sessions;
	}

	#readCache(key: string): string | null {
		return this.#store instanceof SqliteAuthCredentialStore
			? this.#store.getCache(key, { throwOnError: true })
			: this.#store.getCache(key);
	}

	#codexReset(): string | undefined {
		try {
			const shared = this.#readCache(CODEX_RESET_KEY);
			this.#unverifiedCodexReset = undefined;
			return shared ?? undefined;
		} catch (err) {
			// Do not validate an old manual pin against a cached generation. Pins
			// made during an outage stay in memory only until reads recover.
			logger.debug("Failed to read Codex session reset", { err });
			return (this.#unverifiedCodexReset ??= crypto.randomUUID());
		}
	}

	/** True when `reset` is the outage stand-in from {@link #codexReset}, not the shared generation. */
	#codexResetUnreadable(reset: string | undefined): boolean {
		return reset !== undefined && reset === this.#unverifiedCodexReset;
	}

	/** Reset ordinary affinity without releasing a Codex character's durable identity. */
	clearProvider(provider: string): void {
		this.#persistedSticky.delete(provider);
		const prefix = `${SESSION_STICKY_CACHE_PREFIX}${provider}:`;
		if (provider === CODEX) {
			const sessions = this.#sessionLastCredential.get(provider);
			if (sessions) {
				for (const id of sessions.keys()) {
					if (!sessions.peek(id)?.exactLabel) sessions.delete(id);
				}
			}
			this.#unverifiedCodexReset = undefined;
			if (!this.#persist) {
				this.#ignoreSavedCodexPins = true;
				return;
			}
			const generation = crypto.randomUUID();
			if (this.#store instanceof SqliteAuthCredentialStore) {
				this.#store.resetOrdinarySessionPins(prefix, CODEX_RESET_KEY, generation);
			} else {
				// Broker caches cannot selectively delete a prefix containing exact pins.
				this.#store.setCache(CODEX_RESET_KEY, generation, Number.MAX_SAFE_INTEGER);
				if (this.#store.getCache(CODEX_RESET_KEY) !== generation) {
					throw new Error("Failed to publish session pin reset");
				}
			}
			return;
		}
		this.#sessionLastCredential.delete(provider);
		if (!this.#persist) return;
		try {
			this.#store.deleteCachePrefix?.(prefix);
		} catch (err) {
			logger.debug("Failed to clear provider session sticky credentials from persistent store cache", { err });
		}
	}

	/** Drop only this in-memory session pin after OAuth selection falls through. */
	forget(provider: string, sessionId: string): void {
		this.#sessionLastCredential.get(provider)?.delete(sessionId);
	}

	/**
	 * Records which credential was used for a session (for rate-limit switching).
	 * `lastUsedAtMs` backdates the sticky (session-file pin restores on resume);
	 * it defaults to now for live selections. Automatic re-recording of the same
	 * durable row preserves an explicit user pin.
	 *
	 * The in-memory sticky is always exact. The persisted row is rewritten only
	 * when the credential, its type, or explicitness changes, or when the stored
	 * last-use drifts by {@link SESSION_STICKY_PERSIST_INTERVAL_MS} — per-request
	 * rewrites were pure database churn.
	 */
	record(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		lastUsedAtMs?: number,
		explicit = false,
		exactLabel?: string,
	): boolean {
		if (!sessionId || !this.#permits(provider, sessionId, index)) return false;
		const nowMs = lastUsedAtMs ?? Date.now();
		const credentialId = this.#pool.entries(provider)[index]?.id;
		if (credentialId === undefined) return false;
		const sessionMap = SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider);
		// A session-file restore may be the first access to a persisted character pin.
		const restoring = protectsExplicitPins(provider) && !explicit && lastUsedAtMs !== undefined;
		const previous = restoring ? this.#lookup(provider, sessionId) : sessionMap.get(sessionId);
		if (previous === null) return false;
		const sameCredential = previous?.type === type && previous.credentialId === credentialId;
		if (!explicit && !sameCredential && (previous?.exactLabel || (protectsExplicitPins(provider) && previous?.explicit))) {
			return false;
		}
		const isExplicit = explicit || (sameCredential && previous?.explicit === true);
		const pinGeneration = explicit ? crypto.randomUUID() : isExplicit ? previous?.pinGeneration : undefined;
		// An explicit pin states its own summon label (absent clears it); an
		// automatic re-record of the same row keeps the summon identity.
		const keptExactLabel = exactLabel ?? (!explicit && sameCredential ? previous?.exactLabel : undefined);
		// A peer can reset between the selection check and this write. Never
		// promote an in-flight selection to a generation it did not observe.
		const renewing = !explicit && previous !== undefined;
		const sessionCredential: SessionCredential = {
			type,
			index,
			credentialId,
			lastUsedAtMs: nowMs,
			...(isExplicit ? { explicit: true as const } : {}),
			...(pinGeneration === undefined ? {} : { pinGeneration }),
			...(keptExactLabel ? { exactLabel: keptExactLabel } : {}),
			...(provider === CODEX && !keptExactLabel
				? { resetGeneration: renewing ? previous.resetGeneration : this.#codexReset() }
				: {}),
		};
		sessionMap.set(sessionId, sessionCredential);
		this.#releasedSaved.get(provider)?.delete(sessionId);

		if (
			!this.#persist ||
			(this.#unverifiedCodexReset && sessionCredential.resetGeneration === this.#unverifiedCodexReset)
		) {
			return true;
		}
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		const expiresAtSec = Math.floor(nowMs / 1000) + SESSION_STICKY_TTL_SEC;
		const persistedSessions = SessionAffinity.#sessionsFor(this.#persistedSticky, provider);
		const persisted = persistedSessions.get(sessionId);
		if (
			persisted &&
			persisted.type === type &&
			persisted.credentialId === credentialId &&
			persisted.explicit === isExplicit &&
			persisted.pinGeneration === pinGeneration &&
			persisted.exactLabel === keptExactLabel &&
			Math.abs(nowMs - persisted.lastUsedAtMs) < SESSION_STICKY_PERSIST_INTERVAL_MS
		) {
			return true;
		}
		try {
			this.#store.setCache(cacheKey, JSON.stringify(sessionCredential), expiresAtSec);
			persistedSessions.set(sessionId, {
				type,
				credentialId,
				explicit: isExplicit,
				pinGeneration,
				lastUsedAtMs: nowMs,
				exactLabel: keptExactLabel,
			});
		} catch (err) {
			persistedSessions.delete(sessionId);
			logger.debug("Failed to write session sticky credential to persistent store cache", { err });
		}
		return true;
	}

	/**
	 * Records the credential an automatic selection chose, unless an explicit
	 * pin was installed after the selection read `basis` (the session's
	 * {@link get} result when it began). Selection awaits usage reports and
	 * refreshes, so a `/session pin` can land mid-flight; that pin wins.
	 */
	recordSelection(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		basis: SessionCredential | undefined,
	): void {
		if (!sessionId) return;
		const current = this.get(provider, sessionId);
		if (provider === CODEX && basis && (!current || basis.resetGeneration !== current.resetGeneration)) return;
		const pinnedSince =
			current?.explicit === true && (basis?.explicit !== true || current.pinGeneration !== basis.pinGeneration);
		if (!pinnedSince) this.record(provider, sessionId, type, index);
	}

	/**
	 * Retrieves the last credential used by a session. A restricted session
	 * never sees a pin outside its allowlist — inherited, restored, or recorded
	 * before the restriction — so it re-ranks inside the allowlist instead.
	 */
	get(provider: string, sessionId: string | undefined, forSelection = false): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const credential = this.#lookup(provider, sessionId);
		if (credential && credential.index >= 0 && this.#permits(provider, sessionId, credential.index)) return credential;
		if (forSelection && protectsExplicitPins(provider)) {
			if (credential === null) throw new Error("Cannot verify the session's OAuth account");
			if (credential?.explicit || credential?.exactLabel) throw new Error("Pinned OAuth account unavailable");
		}
		return undefined;
	}

	/** A disappeared exact row is not an active account, but still forbids sibling selection. */
	exactPin(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const pin = this.#lookup(provider, sessionId);
		if (pin === null) throw new Error("Cannot verify the session's OAuth account");
		return pin?.type === "oauth" && pin.exactLabel ? pin : undefined;
	}

	/**
	 * `SessionsApi.sticky`: read-only display/attribution view of {@link get} —
	 * the stored credential row that most recently served the session,
	 * including API-key rows (which have no OAuth identity to attribute by).
	 *
	 * Returns `undefined` when an override would be served instead of stored
	 * rows: `KeyCascade` resolves runtime (`--api-key`) and config keys ahead
	 * of the pool, and an env key can take over once stored rows go unusable —
	 * its branch only forgets the in-memory pin, so a persisted row survives
	 * and must not be reported as the session's auth source.
	 */
	sticky(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		const pin = this.get(provider, sessionId);
		if (!pin) return undefined;
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;
		if (!restricted && getEnvApiKey(provider)) return undefined;
		// CUELO: the weekly-fallback key file serves this session; its persisted OAuth row is not the source.
		if (this.#cueloKeyFallbackSessions.get(provider)?.has(sessionId ?? "")) return undefined;
		return pin;
	}

	/** Null means the identity could not be verified, not that there is no pin. */
	#lookup(provider: string, sessionId: string): SessionCredential | null | undefined {
		const sessions = this.#sessionLastCredential.get(provider);
		let live = sessions?.get(sessionId);
		if (provider === CODEX && live && !live.exactLabel) {
			const reset = this.#codexReset();
			if (live.resetGeneration !== reset) {
				// A manual pin older than an unreadable reset may still be valid: fail closed, not re-rank.
				// A persisted pin defers to its saved row below, which a shared reset deletes.
				if (live.explicit && !this.#persist && this.#codexResetUnreadable(reset)) return null;
				sessions?.delete(sessionId);
				this.#persistedSticky.get(provider)?.delete(sessionId);
				live = undefined;
			}
		}
		if (live) {
			// Another process can add or drop rows mid-session and the pool is an
			// index-ordered snapshot, so re-resolve the pin through its durable row
			// id: a compacted array must not point the session at a different
			// account, and a deleted account must not hand its slot to a sibling.
			if (live.credentialId === undefined) return live;
			const stored = this.#pool.entries(provider);
			const actualIndex = stored.findIndex(entry => entry.id === live.credentialId);
			if (actualIndex === -1 || stored[actualIndex]?.credential.type !== live.type) {
				if (live.type === "oauth" && (live.exactLabel || (protectsExplicitPins(provider) && live.explicit))) {
					live.index = -1;
					return live;
				}
				this.#sessionLastCredential.get(provider)?.delete(sessionId);
				return undefined;
			}
			live.index = actualIndex;
			return live;
		}
		// A non-persisting session released its pin without deleting the saved row it shares.
		if (this.#releasedSaved.get(provider)?.has(sessionId)) return undefined;
		try {
			const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
			const raw = protectsExplicitPins(provider) ? this.#readCache(cacheKey) : this.#store.getCache(cacheKey);
			if (raw) {
				const val = JSON.parse(raw) as SessionCredential;
				const exactLabel =
					val.type === "oauth" && typeof val.exactLabel === "string" ? val.exactLabel.trim() : undefined;
				if (provider === CODEX && !exactLabel) {
					const reset = this.#ignoreSavedCodexPins ? undefined : this.#codexReset();
					if (this.#ignoreSavedCodexPins || val.resetGeneration !== reset) {
						if (val.explicit === true && this.#codexResetUnreadable(reset)) return null;
						this.#persistedSticky.get(provider)?.delete(sessionId);
						return undefined;
					}
				}

				if (val.credentialId !== undefined) {
					const stored = this.#pool.entries(provider);
					const actualIndex = stored.findIndex(entry => entry.id === val.credentialId);
					if (actualIndex === -1 || stored[actualIndex]?.credential.type !== val.type) {
						if (val.type !== "oauth" || !(exactLabel || (protectsExplicitPins(provider) && val.explicit))) {
							this.#persistedSticky.get(provider)?.delete(sessionId);
							if (this.#persist) this.#store.setCache(cacheKey, "", 0);
							return undefined;
						}
						val.index = -1;
					} else {
						val.index = actualIndex;
					}
				} else {
					// Fallback: drop unsafe index-only cache rows to prevent wrong-account routing
					this.#persistedSticky.get(provider)?.delete(sessionId);
					if (this.#persist) this.#store.setCache(cacheKey, "", 0);
					return undefined;
				}

				const sessionVal: SessionCredential = {
					type: val.type,
					index: val.index,
					credentialId: val.credentialId,
					lastUsedAtMs: val.lastUsedAtMs,
					...(val.explicit === true ? { explicit: true } : {}),
					...(val.pinGeneration === undefined ? {} : { pinGeneration: val.pinGeneration }),
					...(val.resetGeneration === undefined ? {} : { resetGeneration: val.resetGeneration }),
					...(exactLabel ? { exactLabel } : {}),
				};
				if (typeof val.lastUsedAtMs === "number") {
					SessionAffinity.#sessionsFor(this.#persistedSticky, provider).set(sessionId, {
						type: val.type,
						credentialId: val.credentialId,
						explicit: val.explicit === true,
						pinGeneration: val.pinGeneration,
						lastUsedAtMs: val.lastUsedAtMs,
						exactLabel: sessionVal.exactLabel,
					});
				}
				SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, sessionVal);
				return sessionVal;
			}
		} catch (err) {
			logger.debug("Failed to read session sticky credential from persistent store cache", { err });
			if (protectsExplicitPins(provider)) return null;
		}
		return undefined;
	}

	isExplicit(provider: string, sessionId: string | undefined): boolean {
		if (!sessionId) return false;
		const pin = this.#lookup(provider, sessionId);
		if (pin === null) throw new Error("Cannot verify the session's OAuth account");
		return pin?.explicit === true || !!pin?.exactLabel;
	}

	releaseAutomatic(provider: string, sessionId: string): boolean {
		const pin = this.get(provider, sessionId);
		if (!pin || pin.explicit || pin.exactLabel) return false;
		this.clear(provider, sessionId);
		return true;
	}

	recentSessionCounts(provider: string, nowMs: number, windowMs: number, excludeSessionId?: string): Map<number, number> {
		const counts = new Map<number, number>();
		const sessions = this.#sessionLastCredential.get(provider);
		if (!sessions) return counts;
		for (const id of sessions.keys()) {
			const pin = sessions.peek(id);
			if (!pin || id === excludeSessionId || pin.lastUsedAtMs === undefined || nowMs - pin.lastUsedAtMs >= windowMs) continue;
			const key = pin.credentialId;
			if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return counts;
	}

	/** Clears the last credential used by a session for a provider. */
	clear(provider: string, sessionId: string | undefined): void {
		if (!sessionId) return;
		const sessionMap = this.#sessionLastCredential.get(provider);
		if (sessionMap) {
			sessionMap.delete(sessionId);
			if (sessionMap.size === 0) {
				this.#sessionLastCredential.delete(provider);
			}
		}
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		this.#persistedSticky.get(provider)?.delete(sessionId);
		if (!this.#persist) {
			SessionAffinity.#releasedFor(this.#releasedSaved, provider).add(sessionId);
			return;
		}
		try {
			this.#store.setCache(cacheKey, "", 0);
		} catch (err) {
			logger.debug("Failed to clear session sticky credential from persistent store cache", { err });
		}
	}

	/** Non-persisting mode: provider → sessions whose saved row this instance released and must not reload. */
	#releasedSaved = new Map<string, Set<string>>();

	static #releasedFor(map: Map<string, Set<string>>, provider: string): Set<string> {
		let sessions = map.get(provider);
		if (!sessions) {
			sessions = new Set();
			map.set(provider, sessions);
		}
		return sessions;
	}

	/** CUELO: provider → sessions whose latest bearer is the weekly-fallback key file's key. */
	#cueloKeyFallbackSessions = new Map<string, Set<string>>();

	/** CUELO: mark or clear a session as served by the weekly-exhaustion API key (no OAuth attribution). */
	cueloMarkKeyFallback(provider: string, sessionId: string | undefined, active: boolean): void {
		if (!sessionId) return;
		const sessions = this.#cueloKeyFallbackSessions.get(provider);
		if (active) {
			if (sessions) sessions.add(sessionId);
			else this.#cueloKeyFallbackSessions.set(provider, new Set([sessionId]));
			return;
		}
		sessions?.delete(sessionId);
		if (sessions?.size === 0) this.#cueloKeyFallbackSessions.delete(provider);
	}

	activeOAuth(provider: string, sessionId?: string): OAuthCredential | undefined {
		const allCredentials = this.#pool.credentials(provider);
		const oauthCredentials = allCredentials.filter(
			(c): c is OAuthCredential => c.type === "oauth" && this.allows(provider, sessionId, c),
		);
		if (oauthCredentials.length === 0) return undefined;

		// Runtime / config overrides bypass OAuth account_uuid attribution — the
		// caller is authenticating with an explicit key, not the broker's OAuth.
		// A restricted session skips a runtime key, and a config key fails it
		// closed (see `KeyCascade.get`).
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;

		// Prefer the session-sticky credential when available.
		const sessionPref = this.get(provider, sessionId);
		if (!sessionPref && this.exactPin(provider, sessionId)) return undefined;
		// If the session has been routed to a stored API key, do not inject OAuth account_uuid.
		if (sessionPref !== undefined && sessionPref.type !== "oauth") return undefined;

		// When no session-sticky credential is recorded yet (first call before any getApiKey,
		// or all stored credentials are unavailable), the request falls through to the env-key
		// path in getApiKey(), which is not OAuth-authenticated, so account_uuid injection
		// would misattribute traffic. Only apply this guard when sessionPref is absent; a
		// recorded OAuth sticky (sessionPref.type === "oauth") must NOT be blocked even if an
		// env key also happens to exist.
		// CUELO: this session's latest bearer is the weekly-fallback key file's key. The mark wins over
		// a persisted OAuth pin (which forget() does not drop) and is cleared once OAuth serves again.
		if (this.#cueloKeyFallbackSessions.get(provider)?.has(sessionId ?? "")) return undefined;
		if (!restricted && !sessionPref && getEnvApiKey(provider)) return undefined;
		// Resolve the sticky index against the full credential list — the index is
		// recorded against the unfiltered provider array (by record /
		// CredentialSelector.tryOAuth), not the OAuth-only subset, so dereferencing it into the
		// filtered array would be off-by-N when any non-OAuth credential precedes the
		// OAuth ones (e.g. [api_key, oauth_A, oauth_B] stored order).
		const stickyCredential = sessionPref?.type === "oauth" ? allCredentials[sessionPref.index] : undefined;
		return stickyCredential?.type === "oauth" ? stickyCredential : oauthCredentials[0];
	}

	/**
	 * Pin one stored OAuth account as this session's preferred credential.
	 *
	 * The durable credential id keeps the pin stable across credential refreshes,
	 * storage reordering, and process restarts. By default this is an explicit
	 * user pin: ranking and account reserve never evict it; hard unavailability
	 * and auth retry may still route around it.
	 *
	 * `options.restoredAtMs` instead restores an automatic affinity recorded by a
	 * persisted session, backdated to its last use, so it keeps the provider's
	 * warm-window semantics: a resume inside the prompt-cache TTL reuses the
	 * account, a stale resume re-ranks.
	 */
	pin(
		provider: string,
		sessionId: string,
		credentialId: number,
		options?: { restoredAtMs?: number; exactLabel?: string },
	): boolean {
		if (!sessionId || this.#overrides.suppressesOAuth(provider, this.isRestricted(provider, sessionId))) {
			return false;
		}
		const stored = this.#pool.entries(provider);
		const index = stored.findIndex(entry => entry.id === credentialId);
		const target = stored[index];
		if (target?.credential.type !== "oauth" || !this.allows(provider, sessionId, target.credential)) return false;
		const restoredAtMs = options?.restoredAtMs;
		const exactLabel = options?.exactLabel?.trim() || undefined;
		return this.record(
			provider,
			sessionId,
			"oauth",
			index,
			restoredAtMs,
			restoredAtMs === undefined || exactLabel !== undefined,
			exactLabel,
		);
	}

	/** 검증된 exact summon 라벨이며 일반 warm/explicit pin에는 없다. */
	exactLabel(provider: string, sessionId: string | undefined): string | undefined {
		const credential = this.get(provider, sessionId);
		return credential?.type === "oauth" ? credential.exactLabel : undefined;
	}

	/**
	 * Copy stored credential affinities from one live session to another.
	 *
	 * The target receives its own sticky entries, so request resolution, usage
	 * blocking, credential rotation, metadata, and persisted pins all continue
	 * through the target session id without retaining a live dependency on the
	 * source session. `include` limits the copy to the providers it accepts,
	 * given whether the source's affinity is an explicit user pin.
	 */
	inherit(
		sourceSessionId: string,
		targetSessionId: string,
		include?: (provider: string, explicit: boolean) => boolean,
	): number {
		if (!sourceSessionId || !targetSessionId || sourceSessionId === targetSessionId) return 0;
		let inherited = 0;
		for (const provider of this.#pool.providers()) {
			const credential = this.get(provider, sourceSessionId);
			if (!credential || !this.#permits(provider, targetSessionId, credential.index)) continue;
			if (include && !include(provider, credential.explicit === true)) continue;
			const recorded = this.record(
				provider,
				targetSessionId,
				credential.type,
				credential.index,
				credential.lastUsedAtMs,
				credential.explicit === true,
				credential.exactLabel,
			);
			if (recorded) inherited += 1;
		}
		return inherited;
	}

	/**
	 * Release a session's sticky credential so its next `KeyCascade.get` call
	 * re-runs native pool ranking. This never blocks or penalizes the released
	 * account; usage-aware routing uses it when another sibling has more
	 * headroom, before considering a model/provider fallback.
	 */
	release(provider: string, sessionId: string): boolean {
		const credential = this.get(provider, sessionId);
		if (!credential || credential.exactLabel || (protectsExplicitPins(provider) && credential.explicit)) return false;
		this.clear(provider, sessionId);
		return true;
	}
}
