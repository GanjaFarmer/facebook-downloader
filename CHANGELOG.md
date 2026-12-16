# Changelog

## v4.0.19

- Manifest V3 release for Facebook (`facebook.com`).
- If the activation service can't be reached, existing customers keep access for up to 72 hours and no trial downloads are used while access is unconfirmed.
- Popup shows the signed-in email with a "Use a different email" option, and the installed version in the footer.
- Help links open help.serp.store with product and version only (never your email).
- Manifest saved without a UTF-8 byte-order mark; added deterministic ZIP packager (`scripts/package-extension.mjs`).
