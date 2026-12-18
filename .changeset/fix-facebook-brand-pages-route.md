---
"@pinmeto/pinmeto-location-mcp": patch
---

Fix `pinmeto_get_facebook_brandpage_insights` calling `/brand-page/insights/facebook` instead of the API's `/brand-pages/insights/facebook` route, which made every call fail with "Resource not found".
