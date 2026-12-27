import { parseQueryTime, type QueryTime } from "../util/datetime";

export type DatePrecision = "day" | "week" | "month" | "year" | "relative" | "unknown";
export type ParsedNaturalDate = [eventDate: Date, precision: Exclude<DatePrecision, "unknown">, temporalTags: string[]];

export interface TemporalInfo {
	event_date: string | null;
	event_date_precision: DatePrecision;
	temporal_tags: string[];
	primary_signal: string | null;
}

// HANSE: Korean relative phrases share English date and intent semantics.
export function normalizeKoreanRelativeTime(text: string): string {
	const named: Record<string, string> = { "오늘": "today", "어제": "yesterday", "그제": "2 days ago", "그저께": "2 days ago", "지난주": "last week", "이번주": "this week", "지난달": "last month" };
	return text.replace(/(?<![\p{L}\p{N}_])(오늘|어제|그저께|그제|지난\s*주|이번\s*주|지난\s*달|\d+\s*(?:일|주|달)\s*전)(?=$|[^\p{L}\p{N}_]|에는|에서|에|의|은|는|을|를|도|부터|까지|이|가|와|과|로)/gu, phrase => {
		const compact = phrase.replace(/\s/g, "");
		if (named[compact]) return " " + named[compact] + " ";
		const match = /^(\d+)(일|주|달)전$/.exec(compact)!;
		const unit = match[2] === "일" ? "days" : match[2] === "주" ? "weeks" : "months";
		return " " + match[1] + " " + unit + " ago ";
	});
}

// HANSE: Korean calendar phrases name a period a memory was stored in
/** Inclusive UTC days, `YYYY-MM-DD`. */
export interface DateWindow {
	from: string;
	to: string;
}

const MONTH_PART_DAYS: Readonly<Record<string, readonly [number, number]>> = {
	초: [1, 12],
	초순: [1, 12],
	상순: [1, 12],
	중순: [9, 22],
	중반: [9, 22],
	하순: [19, 31],
	말: [19, 31],
	후반: [16, 31],
};

/**
 * The period a request names ("12월 3일", "11월 말", "2026-12-03", "어제", "3일 전", "지난주", "last week"), or
 * null. A month without a year is the latest one not after `now`. Single days widen by one day each way: memories are stamped
 * in UTC and people name local days.
 */
export function namedDateWindow(text: string, now: Date = new Date()): DateWindow | null {
	const around = (day: Date, before: number, after: number): DateWindow => ({
		from: isoDate(addDays(day, -before)),
		to: isoDate(addDays(day, after)),
	});
	const iso = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(text);
	const isoDay = iso && dateUtc(Number(iso[1]), Number(iso[2]), Number(iso[3]));
	if (isoDay) return around(isoDay, 1, 1);

	const month =
		/(?:(\d{4})년\s*)?(?<!\d)(1[0-2]|[1-9])월(?:\s*(\d{1,2})일|\s*(초순|초|상순|중순|중반|하순|말|후반)(?=$|[^\p{L}]|에|쯤|경|부터|까지|의))?/u.exec(
			text,
		);
	if (month) {
		const monthNumber = Number(month[2]);
		const year = month[1]
			? Number(month[1])
			: now.getUTCFullYear() - (monthNumber > now.getUTCMonth() + 1 ? 1 : 0);
		if (month[3]) {
			const day = dateUtc(year, monthNumber, Number(month[3]));
			return day ? around(day, 1, 1) : null;
		}
		const [first, last] = MONTH_PART_DAYS[month[4] ?? ""] ?? [1, 31];
		const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
		return {
			from: isoDate(new Date(Date.UTC(year, monthNumber - 1, first))),
			to: isoDate(new Date(Date.UTC(year, monthNumber - 1, Math.min(last, monthEnd)))),
		};
	}

	// After 주, only a break, a particle or a part of the week: "이번 주제" and "지난 주문" name no period.
	const relative =
		/(?<![\p{L}\p{N}])(?:(어제|그저께|그제|(?:이번|지난)\s*주(?=$|[^\p{L}]|에|엔|(?:의|이|가|도|간|쯤)(?!\p{L})|은|는|부터|부턴|까지|까진|동안|내내|초|중|말)|지난\s*달|day before yesterday|yesterday|this week|last week|last month)|(\d{1,3})\s*(?:(일|days?)|(주|weeks?)|(?:달|개월|months?))\s*(?:전|ago))/iu.exec(
			text,
		);
	if (!relative) return null;
	const monday = addDays(now, -((now.getUTCDay() + 6) % 7));
	switch (relative[1]?.toLowerCase().replace(/\s/g, "")) {
		case "어제":
		case "yesterday":
			return around(addDays(now, -1), 1, 1);
		case "그제":
		case "그저께":
		case "daybeforeyesterday":
			return around(addDays(now, -2), 1, 1);
		case "이번주":
		case "thisweek":
			return around(monday, 1, 7);
		case "지난주":
		case "lastweek":
			return around(addDays(monday, -7), 1, 7);
		case "지난달":
		case "lastmonth":
			return {
				from: isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))),
				to: isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))),
			};
	}
	const count = Number(relative[2]);
	if (relative[3]) return around(addDays(now, -count), 1, 1);
	return relative[4] ? around(addDays(now, -7 * count), 4, 4) : around(addDays(now, -30 * count), 16, 16);
}

const MS_PER_DAY = 86_400_000;

// Day name -> weekday number (Monday=0, Sunday=6), matching Python datetime.weekday().
export const DAY_MAP: Readonly<Record<string, number>> = {
	monday: 0,
	tuesday: 1,
	wednesday: 2,
	thursday: 3,
	friday: 4,
	saturday: 5,
	sunday: 6,
	mon: 0,
	tue: 1,
	wed: 2,
	thu: 3,
	fri: 4,
	sat: 5,
	sun: 6,
};

export const MONTH_MAP: Readonly<Record<string, number>> = {
	january: 1,
	february: 2,
	march: 3,
	april: 4,
	may: 5,
	june: 6,
	july: 7,
	august: 8,
	september: 9,
	october: 10,
	november: 11,
	december: 12,
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};

const NAMED_TIME_KEYS = ["morning", "afternoon", "evening", "night", "midnight", "noon", "dawn", "dusk"] as const;

function dateUtc(year: number, month: number, day: number): Date | undefined {
	const value = new Date(Date.UTC(year, month - 1, day));
	if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) {
		return undefined;
	}
	return value;
}

function addDays(value: Date, days: number): Date {
	return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate() + days));
}

function addSeconds(value: Date, seconds: number): Date {
	return addDays(new Date(value.getTime() + seconds * 1000), 0);
}

function dateOnly(value: Date): Date {
	return dateUtc(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate()) as Date;
}

function isoDate(value: Date): string {
	return value.toISOString().slice(0, 10);
}

function pythonWeekday(value: Date): number {
	return (value.getUTCDay() + 6) % 7;
}

function dayName(value: Date): string {
	const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
	return names[value.getUTCDay()] as string;
}

function isoWeek(value: Date): number {
	const d = dateOnly(value);
	d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	return Math.ceil(((d.getTime() - yearStart.getTime()) / MS_PER_DAY + 1) / 7);
}

function finiteDate(value: Date): Date | undefined {
	return Number.isFinite(value.getTime()) ? value : undefined;
}

function parseReference(reference?: QueryTime): Date {
	return parseQueryTime(reference);
}

export function resolveRelativeDay(reference: Date, dayNameText: string, qualifier = "this"): Date {
	const targetWd = DAY_MAP[dayNameText.toLowerCase()];
	if (targetWd === undefined) return dateOnly(reference);

	const currentWd = pythonWeekday(reference);
	if (qualifier === "this") {
		const diff = (currentWd - targetWd + 7) % 7;
		return addDays(reference, -diff);
	}
	if (qualifier === "last") {
		const diff = ((currentWd - targetWd + 7) % 7) + 7;
		return addDays(reference, -diff);
	}
	if (qualifier === "next") {
		let diff = (targetWd - currentWd + 7) % 7;
		if (diff === 0) diff = 7;
		return addDays(reference, diff);
	}
	return dateOnly(reference);
}

function tagsForDay(value: Date): string[] {
	return [isoDate(value), `week-${isoWeek(value)}-${value.getUTCFullYear()}`, dayName(value)];
}

function deltaDate(reference: Date, num: number, unit: string, direction: 1 | -1): Date | undefined {
	if (!Number.isSafeInteger(num)) return undefined;
	let days = 0;
	switch (unit) {
		case "second":
			return finiteDate(addSeconds(reference, direction * num));
		case "minute":
			return finiteDate(addSeconds(reference, direction * num * 60));
		case "hour":
			return finiteDate(addSeconds(reference, direction * num * 3600));
		case "day":
			days = num;
			break;
		case "week":
			days = num * 7;
			break;
		case "month":
			days = num * 30;
			break;
		case "year":
			days = num * 365;
			break;
		default:
			return undefined;
	}
	return finiteDate(addDays(reference, direction * days));
}

export function parseNlDate(text: string, reference?: QueryTime): ParsedNaturalDate | null {
	const ref = parseReference(reference);
	const textLower = normalizeKoreanRelativeTime(text).toLowerCase().trim();

	let m = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(text);
	if (m !== null) {
		const year = Number.parseInt(m[1] as string, 10);
		const month = Number.parseInt(m[2] as string, 10);
		const day = Number.parseInt(m[3] as string, 10);
		const d = dateUtc(year, month, day);
		if (d !== undefined) return [d, "day", tagsForDay(d)];
	}

	m = /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/.exec(text);
	if (m !== null) {
		const a = Number.parseInt(m[1] as string, 10);
		const b = Number.parseInt(m[2] as string, 10);
		let y = Number.parseInt(m[3] as string, 10);
		if (y < 100) y += 2000;
		const d = a > 12 ? dateUtc(y, b, a) : dateUtc(y, a, b);
		if (d !== undefined) return [d, "day", tagsForDay(d)];
	}

	m =
		/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/.exec(
			textLower,
		);
	if (m !== null) {
		const month = MONTH_MAP[m[1] as string] ?? 1;
		const day = Number.parseInt(m[2] as string, 10);
		const year = m[3] === undefined ? ref.getUTCFullYear() : Number.parseInt(m[3], 10);
		const d = dateUtc(year, month, day);
		if (d !== undefined) return [d, "day", tagsForDay(d)];
	}

	if (/\btoday\b/.test(textLower)) {
		const d = dateOnly(ref);
		return [d, "day", [isoDate(d), dayName(d)]];
	}

	// HANSE: compound relative day precedes yesterday
	if (/\bday before yesterday\b/.test(textLower) || /\bday\s+before\s+yesterday\b/.test(textLower)) {
		const d = addDays(ref, -2);
		return [d, "day", [isoDate(d)]];
	}

	if (/\byesterday\b/.test(textLower)) {
		const d = addDays(ref, -1);
		return [d, "day", [isoDate(d), dayName(d), "yesterday"]];
	}

	if (/\btomorrow\b/.test(textLower)) {
		const d = addDays(ref, 1);
		return [d, "day", [isoDate(d), dayName(d), "tomorrow"]];
	}

	m =
		/\b(last|this|next)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b/.exec(
			textLower,
		);
	if (m !== null) {
		const qualifier = m[1] as string;
		const parsedDayName = m[2] as string;
		const d = resolveRelativeDay(ref, parsedDayName, qualifier);
		return [d, "day", [isoDate(d), `week-${isoWeek(d)}-${d.getUTCFullYear()}`, parsedDayName, qualifier]];
	}

	m = /\b(on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(textLower);
	if (m !== null) {
		const parsedDayName = m[2] as string;
		const d = resolveRelativeDay(ref, parsedDayName, "this");
		return [d, "day", [isoDate(d), `week-${isoWeek(d)}-${d.getUTCFullYear()}`, parsedDayName]];
	}

	m = /\b(this|last|next)\s+(week|month|year)\b/.exec(textLower);
	if (m !== null) {
		const qualifier = m[1] as string;
		const unit = m[2] as string;
		const refDate = dateOnly(ref);
		if (qualifier === "this") {
			if (unit === "week")
				return [refDate, "week", [`week-${isoWeek(refDate)}-${refDate.getUTCFullYear()}`, "this-week"]];
			if (unit === "month")
				return [
					refDate,
					"month",
					[`${refDate.getUTCFullYear()}-${String(refDate.getUTCMonth() + 1).padStart(2, "0")}`, "this-month"],
				];
			if (unit === "year") return [refDate, "year", [String(refDate.getUTCFullYear()), "this-year"]];
		} else if (qualifier === "last") {
			if (unit === "week") {
				const d = addDays(ref, -7);
				return [d, "week", [`week-${isoWeek(d)}-${d.getUTCFullYear()}`, "last-week"]];
			}
			if (unit === "month") {
				const year = ref.getUTCMonth() === 0 ? ref.getUTCFullYear() - 1 : ref.getUTCFullYear();
				const month = ref.getUTCMonth() === 0 ? 12 : ref.getUTCMonth();
				const d = dateUtc(year, month, 1) as Date;
				return [
					d,
					"month",
					[`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`, "last-month"],
				];
			}
			if (unit === "year") {
				const d = dateUtc(ref.getUTCFullYear() - 1, 1, 1) as Date;
				return [d, "year", [String(d.getUTCFullYear()), "last-year"]];
			}
		} else if (qualifier === "next") {
			if (unit === "week") {
				const d = addDays(ref, 7);
				return [d, "week", [`week-${isoWeek(d)}-${d.getUTCFullYear()}`, "next-week"]];
			}
			if (unit === "month") {
				const year = ref.getUTCMonth() === 11 ? ref.getUTCFullYear() + 1 : ref.getUTCFullYear();
				const month = ref.getUTCMonth() === 11 ? 1 : ref.getUTCMonth() + 2;
				const d = dateUtc(year, month, 1) as Date;
				return [
					d,
					"month",
					[`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`, "next-month"],
				];
			}
			if (unit === "year") {
				const d = dateUtc(ref.getUTCFullYear() + 1, 1, 1) as Date;
				return [d, "year", [String(d.getUTCFullYear()), "next-year"]];
			}
		}
	}

	m = /\b(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+(ago|before|earlier|back)\b/.exec(textLower);
	if (m !== null) {
		const num = Number.parseInt(m[1] as string, 10);
		const unit = m[2] as string;
		const d = deltaDate(ref, num, unit, -1);
		if (d === undefined) return null;
		return [d, unit === "day" || unit === "hour" ? "day" : "week", [isoDate(d), `${num}-${unit}s-ago`]];
	}

	m = /\bin\s+(\d+)\s+(second|minute|hour|day|week|month|year)s?\b/.exec(textLower);
	if (m !== null) {
		const num = Number.parseInt(m[1] as string, 10);
		const unit = m[2] as string;
		const d = deltaDate(ref, num, unit, 1);
		if (d === undefined) return null;
		return [d, unit === "day" || unit === "hour" ? "day" : "week", [isoDate(d), `in-${num}-${unit}s`]];
	}

	if (/\b(recently|lately|not long ago)\b/.test(textLower)) {
		return [dateOnly(ref), "relative", ["recently"]];
	}

	if (/\b(a while ago|some time ago|long ago)\b/.test(textLower)) {
		return [dateOnly(ref), "relative", ["vague"]];
	}

	return null;
}

export function extractTemporal(text: string, reference?: QueryTime): TemporalInfo {
	const result = parseNlDate(text, reference);
	const tags: string[] = [];
	const textLower = text.toLowerCase();
	for (const timeName of NAMED_TIME_KEYS) {
		if (textLower.includes(timeName)) {
			tags.push(timeName);
			break;
		}
	}

	if (result === null) {
		return {
			event_date: null,
			event_date_precision: "unknown",
			temporal_tags: tags,
			primary_signal: tags[0] ?? null,
		};
	}

	const [eventDate, precision, parsedTags] = result;
	const allTags = parsedTags.concat(tags);
	return {
		event_date: isoDate(eventDate),
		event_date_precision: precision,
		temporal_tags: allTags,
		primary_signal: allTags[0] ?? null,
	};
}
