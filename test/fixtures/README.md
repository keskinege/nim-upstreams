# Captured API payloads

Two real `/api/platform/v1/analytics/metrics` responses, kept so the unit and
browser tests run with no NIM, no credentials and no network.

| File | What it exercises |
|---|---|
| `k3s-live.json` | Kubernetes-hosted instances: `hostname` is a pod name, several upstreams per instance, all peers healthy |
| `stale-week.json` | Instances whose last sample is days old — staleness, `unavail`, and a window with no fresh data |

Shapes, timestamps, counts and states are exactly as captured. **Hostnames and
globally routable addresses were rewritten** to example values
(`203.0.113.0/24`, `2001:db8::/32`); private addresses are untouched. Nothing
here identifies a real deployment.
