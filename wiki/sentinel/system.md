# System

General health and version endpoints. No shared prefix beyond `/api`.

## `GET /api/health`

Health check. Returns broker connection status and current trading mode.

**Response**
```json
{
  "status": "healthy",
  "broker_connected": true,
  "trading_mode": "research"
}
```

| Field | Description |
|-------|-------------|
| `status` | `"healthy"` when the service is operational |
| `broker_connected` | Whether the broker connection is active |
| `trading_mode` | `"research"` (default, no real orders) or `"live"` (real execution) |

## `GET /api/version`

Returns the application version string.

**Response**
```json
{ "version": "v2026.04.14.04.47" }
```

Version format: `v{YYYY}.{MM}.{DD}.{HH}.{MM}` (date-based).
