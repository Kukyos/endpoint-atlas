# Endpoint Atlas

A Chrome extension that records every endpoint a site uses while you browse it. It maps how those endpoints connect and tells you which ones need a session and which answer without one.

![Map of a test shop: pages are circles, API calls are squares, colour is the session verdict](docs/map-overview.png)

## What it does

1. **Records every URL under a domain you choose**, subdomains included, with the request and response headers. Response bodies are never stored.
2. **Collapses URLs into endpoints**, so `/api/orders/7001` and `/api/orders/7002` become one endpoint, `GET /api/orders/:id`. Numeric ids, UUIDs, hashes, dates, emails and long tokens all collapse this way.
3. **Builds the navigation graph.** Each endpoint knows what led to it:
   - **navigation**: a page to the next page, including single-page-app routes (`pushState` and `#/` routes)
   - **call**: a page to the API requests and assets it loads
   - **redirect**: dashed lines, for example `/account` sending you to `/login`
4. **Measures density.** Directed density (links ÷ possible links), average degree, and the most connected endpoints. Node size grows with how many links an endpoint has.
5. **Checks which endpoints need a session**, in two ways:
   - *While you browse:* a request that succeeds with no cookie or token is open, and a 401/403 means it is protected.
   - *Verify sessions:* every GET endpoint is replayed three times with the same headers as the original: twice with your session, once without cookies or tokens. The answers are compared by status and by a SHA-256 of the body (the body is hashed, then thrown away).

| Verdict | Meaning |
|---|---|
| **Needs a session** | Without a session it gets 401/403 or a redirect (usually to login) |
| **Open** | Same answer with and without a session |
| **Varies** | Answers without a session, but with different content (for example a personalised greeting) |
| **Not known yet** | Not enough evidence. The reason is shown on the endpoint |

POST, PUT, PATCH and DELETE are never replayed, because that could change data. Their verdict comes only from what the browser saw.

![An open endpoint, with the evidence for the verdict](docs/map-open-endpoint.png)

## Install

1. Download or clone this repo.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `ext` folder.
3. Click the extension icon, type a domain (`app.example.com`), and press **Start**.
4. Use the site: log in, click around, log out. Then open the map and press **Verify sessions**.

Export options:
- **Every request with headers (HAR):** opens in Chrome DevTools, Burp, Postman or any HAR viewer.
- **The full map as JSON:** endpoints, links, verdicts and density.
- **The endpoint list as CSV.**
- **The graph as a PNG.**

Cookie and token values are redacted by default. The request log keeps up to 20,000 requests per domain.

## Tested

- `npm test` runs unit tests for path templating, verdicts, density and redaction.
- `npm run e2e` loads the extension into Chromium and drives a local shop with a real login (`test/fixture-server.mjs`). That shop has a session cookie, a bearer-token API, a single-page route, redirects, a personalised endpoint, and one deliberate leak: `/api/orders/:id` returns order details to anyone. The test checks all 12 verdicts and 7 link types against the expected answers. It also checks that every request reaches the HAR with its headers, and that neither export leaks a cookie or token.
- `node test/e2e.mjs real` records news.ycombinator.com, github.com and the OWASP Juice Shop demo, then saves a screenshot of each map in `docs/`. On the Juice Shop it flags `/rest/admin/application-configuration` as open without a session. On GitHub, logged out, it marks `/settings/profile` as needing a session because it redirects to login.

![The Juice Shop demo, recorded and verified](docs/real-demo_owasp-juice_shop.png)

## Limits

- Verify replays from the extension. If a site ties the session to something other than cookies and the request's own headers (a client certificate, a request signature), mark it as needing a manual check.
- Credential headers are detected by name: cookies, `Authorization`, and anything containing token, auth, session, api-key, jwt, csrf, secret or signature. A custom name outside that list would look like an ordinary header.
- Single-page routes never hit the server. Their protection is whatever their API calls enforce, so they show as "Not known yet" with that reason.
- Only use it on sites you own or are allowed to test.

Built with Cytoscape.js. The fonts are Schibsted Grotesk and IBM Plex Mono (OFL).
