# Workbox address handler for macOS

The opt-in helper opens `workbox://` links in the default browser using a configured local Workbox instance. It requires macOS 12 or later. Workbox’s **Open address** field works without the helper.

## Build and enable

Build with Xcode or its Command Line Tools on a Mac. Choose an output directory with no previous helper bundle.

```sh
scripts/address-handler/macos/build.sh /tmp/workbox-macos-build
```

This builds for the Mac’s architecture and signs ad hoc for local testing. For release builds, set `WORKBOX_CODESIGN_IDENTITY` to the release Developer ID Application identity before running the build script. It signs with the hardened runtime and a secure timestamp. Apply the release’s normal notarization and distribution steps before shipping the signed bundle.

Copy the bundle into `~/Applications` or `/Applications`. Start Workbox, then open the handler’s configuration.

```sh
open -n "$HOME/Applications/Workbox Address Handler.app" --args --configure
```

Enter an HTTP(S) loopback origin such as `http://127.0.0.1:4123`, click **Enable**, and follow any macOS confirmation. Use `localhost`, `127.0.0.1`, or `[::1]` with your Workbox port. The bundle permits local HTTP probes, with explicit ATS exceptions for the IPv4 and IPv6 loopback literals. HTTPS requires a certificate trusted by macOS. The helper stores the origin per user before requesting the association and restores the previous setting if registration fails. Run the same configuration command to change the port or re-enable the handler.

Click a `workbox://` link in your browser and accept its handoff prompt if shown. The helper checks the configured instance and opens the matching destination in Workbox. If it reports that Workbox is unavailable, start Workbox or correct the saved origin, then try again.

## Upgrade or remove

Quit running copies of **Workbox Address Handler** using Activity Monitor before replacing the bundle. Keep the same bundle identifier and installation location, then run configuration again if macOS prompts for a new handler. The saved origin survives replacement.

To disable the handoff, quit the helper and move the bundle to the Trash. To remove its saved origin as well, delete `~/Library/Application Support/org.hubnot.workbox.address-handler/`. Do not change Safari’s default-browser settings to remove the Workbox handler.

## DL-002 acceptance

Use a signed macOS release candidate, a known Firewalker fixture on a non-default port, and Safari as the default browser.

1. Click `workbox://projects/firewalker/` on a regular HTTP(S) page. Follow any confirmation and verify that Safari opens Firewalker on the configured origin and port. Compare it with the in-app paste result.
2. Repeat the link while the handler is running. Quit the helper and repeat to exercise cold activation.
3. If Safari or macOS shows a handoff prompt, cancel it and check that Workbox does not open a destination.
4. Stop the fixture server and repeat the click. Check that the handler explains how to start or configure Workbox.
5. Remove the helper and confirm that paste still works. Record macOS and Safari versions, handler build, configured port, and result.

DL-002 requires an actual macOS and Safari run. A Swift syntax or probe check on Linux does not qualify a release.

## Check the server before a Mac handoff

From the repository root, build Workbox and run the address checks with the
pinned Hubnot binary and a local Playwright installation. Set
`WORKBOX_CHROME_BIN` if Chrome is outside Playwright’s default location.

```sh
npm run build
WORKBOX_ADDRESS_HANDLER_TEST=1 \
  WORKBOX_HN_BIN=/path/to/hn \
  WORKBOX_PLAYWRIGHT_MODULE=/path/to/playwright-core \
  node --import tsx --test tests/address-handler.test.ts \
    tests/workbox-address.test.ts tests/address-continuation.test.ts
```

The test starts the production server on an ephemeral loopback port, checks
the readiness header, then compares a handler-style URL and the navigation
form using a disposable Firewalker repository. Both must show the same file.
The test does not register a protocol handler.

For the native test, serve [the click fixture](handoff.html) from a separate
loopback origin, for example with this command from the repository root.

```sh
python3 -m http.server 8099 --bind 127.0.0.1 --directory scripts/address-handler/macos
```

Open http://127.0.0.1:8099/handoff.html in Safari. The configured Workbox
instance must have the project ID `firewalker`. Its repository browser should
open at `/p/firewalker/code`. Stop the fixture server after testing.
