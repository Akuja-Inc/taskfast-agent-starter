# Console evidence captures and the page CSP

- `test/fixtures/tui-host.mjs` delivers its event 1.5 s after the stream connects, which opens a job conversation; wait for the same list count before each before and after capture, or the pair differs for a reason that is not the change. (issue #362)
- The console page's CSP (`script-src 'unsafe-inline'`) refuses Playwright's `evaluate` and `wait_for_function` during evidence captures; create the browser context with `bypass_csp=True` to drive the page. (issue #30)
- A stream push keeps the console reader's scroll position, so a queue row or band that appears near the composer can sit below the fold in a viewport capture; scroll to `document.documentElement.scrollHeight` before each evidence screenshot. (issue #57)
- After a full-page Playwright screenshot at phone width, Chromium can deliver a click's mouse-up to another element, so the click never fires; activate the control by keyboard (focus, then Enter) in the capture. (PR #134)
