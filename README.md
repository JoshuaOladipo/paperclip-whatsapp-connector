# Paperclip WhatsApp connector

Native Apps setup and chat routing for WhatsApp direct text messages, using Baileys linked-device sessions. Includes a source patch for the Paperclip host and an overlay; this is not a dynamically loadable plugin. The previously staged standalone gateway is a separate deployment and must remain stopped when using this connector.

## Install

Requires Node 22.13+ and a Paperclip source checkout compatible with the included patch. Back up your checkout and instance data first. The installer checks the whole patch and refuses to overwrite overlay files. Run it against a stopped development or staging host; it does not restart the running instance.

```sh
npm ci
npm test
node scripts/install.mjs /path/to/paperclip --check
node scripts/install.mjs /path/to/paperclip
```

In the host checkout, run its normal package-manager install to update its lockfile (the patch adds `baileys`, `qrcode` and QR types), then run its build/check commands and restart through your normal supervisor. Review and commit the host diff and regenerated lockfile. The patch is tied to the installed host snapshot; incompatible versions fail the preflight and require manual porting. Do not force it onto a different host version.

## Connect in Apps

Choose WhatsApp → Chat with an agent, select the target agent and enter exact international allowed sender phone numbers. Start pairing and scan the private QR using WhatsApp → Linked devices → Link a device. Connection detail shows pairing state; use the existing Reconnect and Disconnect actions to control the endpoint. A reconnect may require scanning a fresh QR. Allowlist replacement occurs through reconnect setup; leaving it blank retains the current list.

Only fresh direct text messages from allowed senders enter native Paperclip chat routing. Groups, broadcasts, history backfill, media, wrapped messages, message edits and deletion are unsupported. Agent replies use the host's native chat publication path. No standalone API key is needed.

## Operations and privacy

Sessions are encrypted with a per-endpoint key kept in Paperclip credentials. Session files use private permissions and atomic writes under the instance `chat-sessions/whatsapp` directory. Set `PAPERCLIP_WHATSAPP_DATA_DIR` to change this root. Persist it with instance storage and back up both credentials and encrypted sessions. Multiple host replicas require shared session storage and the host database receiver lease. Pairing QR data is transient and board-authorized; treat it as private account access.

Disconnect stops the receiver. To decommission, disconnect in Paperclip and unlink the device in WhatsApp; remove retained session files under your retention policy. Delivery follows host admission/deduplication and retry behavior; transport failures around sends can cause duplicate replies. Baileys is an unofficial protocol; use an account you control and follow WhatsApp's terms.

## Validation

`npm test` covers allowlists, direct-message filtering, encrypted scoped session storage, socket ownership/send fencing, shutdown and QR/logout state. Tests use fake sockets; they do not pair an account or send a live message. Full host checks and live acceptance remain necessary.

Before production, verify Apps visibility, authorized QR access, pairing, one allowed direct text and agent reply, rejection of an unlisted sender, restart without re-pairing, reconnect/disconnect and lease behavior on your deployment. Full host typechecking previously exceeded the development container memory limit; do not treat transport unit tests as end-to-end acceptance.

## Remove

Stop the host, revert the tracked patch and remove only the overlay files listed in `manifest.json` after reviewing local changes. Restore the host dependency lockfile and rebuild. Unlink the WhatsApp device if retiring the integration.
