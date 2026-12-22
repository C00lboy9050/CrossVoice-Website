# CrossVoice Website 1.1.1 patch

This ZIP is intentionally FLATTENED for the Render service's existing Root Directory `voice-site`.

## Apply it in GitHub
1. Open your `CrossVoice-Website` repository.
2. Open the existing `voice-site` folder (the same folder that already contains `server.js` and `package.json`).
3. Upload the contents of this ZIP into that folder, replacing the existing files when GitHub asks.
4. Make sure the final paths are exactly:
   - `voice-site/server.js`
   - `voice-site/package.json`
   - `voice-site/public/index.html`
   - `voice-site/public/app.js`
   - `voice-site/public/styles.css`
5. Do NOT create `voice-site/voice-site/`. Do NOT put `BRIDGE_SECRET` in GitHub.
6. Commit the changes and wait for Render to redeploy.

## Verify the new deployment
Open `https://YOUR-SERVICE.onrender.com/health`. The JSON must include:

```json
{
  "ok": true,
  "version": "1.1.1",
  "codePairing": true,
  "bridgeConnected": true
}
```

`bridgeConnected` can be `false` when the Minecraft server is offline; the important deployment markers are `version: 1.1.1` and `codePairing: true`.

Then test a fresh link from Minecraft, such as `https://YOUR-SERVICE.onrender.com/ABCD2345`. The site should return the CrossVoice page, not `Cannot GET`.
