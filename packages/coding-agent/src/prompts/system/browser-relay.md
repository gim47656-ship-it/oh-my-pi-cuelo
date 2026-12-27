# Browser Relay

{% if only %}This session was started from omp's extension in the user's Chrome: `browser.open` drives that Chrome, signed in as the user, and tabs it opens appear in the user's window (omp tab group). There is no other browser: `app` accepts only `"relay"`.{% else %}The browser relay is on: `browser.open` without `app` drives the user's own Chrome, signed in as them. {% if cdpUrl %}Pass `app: "auto"` to open in the browser at `browser.cdpUrl` ({{ cdpUrl }}) instead.{% elif tern %}Pass `app: "auto"` for omp's own Tern picture-in-picture instead.{% elif cmux %}Pass `app: "auto"` for omp's own cmux browser surface instead.{% else %}Pass `app: "auto"` for a throwaway managed browser.{% endif %}{% endif %}

Where ego lite is installed (the `ego_browser` tool runs), browser work, headless checks included, runs in its own ego TaskSpace through `ego_browser`; use `browser.open` through the relay only for a tab the user named, passing it as `app.target`.
