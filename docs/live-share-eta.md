# Live Share ETA for iOS

Pending migration and Web release. Use HTTPS POST to
`https://fbumdslhguoytlhlrkyr.supabase.co/rest/v1/rpc/<function>`.
Send Content-Type application/json and apikey with the project's public publishable key.
Owner calls also require Authorization Bearer with the signed-in user's Supabase access token.
Use RFC 3339 timestamps with an explicit offset. Examples are fictitious.

## create_eta

Request and response, assuming server time 17:00 UTC

```json
{"p_arrival":"2026-12-12T17:18:00Z"}
```
```json
{"id":"11111111-2222-4333-8444-555555555555","token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expires_at":"2026-12-12T18:18:00+00:00"}
```

Share `https://app.kovamaps.com/eta.html#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
using the returned 64 lowercase hex characters after #. Anyone with the link can read the estimate.
Keep the owner UUID handle and expiry for stop and updates. The token is returned once.
Never record the link, token, request/response bodies or auth headers in logs, analytics,
crash reports or link shorteners. Disable body capture in infrastructure too. The viewer
removes the fragment on open, so refresh requires reopening the original message.

Initial arrival must be strictly future and at most 12 hours ahead. Expiry is fixed
at initial arrival plus one hour (maximum 13 hours). Limit 30 unexpired links per
owner including stopped ones. Invalid creation or limit returns HTTP 400 (22023).
Avoid automatic create retries after ambiguous timeouts.

## update_eta

Serialize owner requests. Refresh about every 60 seconds even if unchanged.

```json
{"p_id":"11111111-2222-4333-8444-555555555555","p_arrival":"2026-12-12T17:25:00Z"}
```

To revoke on stop, cancellation or arrival, send the explicit JSON null (Swift
encodeNil, do not omit the field).

```json
{"p_id":"11111111-2222-4333-8444-555555555555","p_arrival":null}
```

Both return JSON `true` on success or `false` for missing, foreign, stopped,
expired or out-of-range updates. Arrival must be after now and strictly before
expiry. Stop is permanent. Retry failed network stops until confirmed or expired.
If the trip outlasts the window, stop and explicitly share a new link.

## read_eta

Anonymous POST with publishable key only, no session or Authorization.

```json
{"p_token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
```
```json
{"state":"live","arrival_at":"2026-12-12T17:18:00+00:00","updated_at":"2026-12-12T17:00:00+00:00","expires_at":"2026-12-12T18:18:00+00:00","server_at":"2026-12-12T17:01:00+00:00"}
```

State becomes stale after 120 seconds without updates or when arrival passes.
Terminal responses contain only state, e.g. `{"state":"stopped"}`, `{"state":"expired"}`
or `{"state":"invalid"}`. Expiry takes precedence. Expired rows are inaccessible
and removed on the owner's next creation more than a day later, or on account deletion.
No scheduled purge. No coordinates, destination, names or account IDs in viewer data.
Visible viewers poll every 30 seconds after completion, retry errors after 60 seconds
and time out requests after 10 seconds. Stop takes effect on the server immediately.
Offline viewers can retain a labeled last estimate until local expiry.
