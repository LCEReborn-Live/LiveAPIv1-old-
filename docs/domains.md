# Public domains

| Purpose | Address | Server |
| --- | --- | --- |
| Website and browser sign-in | `lcereborn.xyz`, `live.lcereborn.xyz` | `158.178.145.216` |
| API | `api.lcereborn.xyz` | `158.178.145.216` |
| Legacy website/API | `api.kerneldev.qzz.io` | `158.178.145.216` |
| Standby relay | `relaytwo.lcereborn.xyz` | `84.235.187.134` |
| Legacy standby relay alias | `relaytwo.kerneldev.qzz.io` | `84.235.187.134` |

The website and API names terminate HTTPS in Caddy and proxy to the same local API process and database. API aliases serve requests directly, without redirects. The website uses relative API URLs on these supported origins. Browser storage is per origin, so a new domain requires one sign-in; account records and bearer tokens remain shared.

Allow the website origins in `LIVE_WEB_ORIGINS` when calling the API across domains. Keep the old domain, DNS records and automatic certificate renewal for installed clients. The primary relay still advertises `api.kerneldev.qzz.io`, matching its TLS certificate; changing the API hostname does not require changing this relay endpoint.

The standby relay advertises `relaytwo.lcereborn.xyz`. Its Certbot certificate lineage remains `relaytwo.kerneldev.qzz.io` and contains **both** relay names as subject alternative names. Keep both names in certificate renewal and keep the old DNS alias: the relay validates TLS hostname normally. The management listener remains private on loopback and is reached from the API through the existing SSH tunnel.

Domain aliases do not change the standby policy: new rooms use VPS2 when primary available memory falls below the configured reserve; running rooms remain on their assigned node.
