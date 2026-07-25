# Route all Projects through one Inbox Identity

One Slopline process exposes a single Nostr Inbox Identity and relay set for every configured Project. Submissions carry no Project ID; after decryption, the router uses the bare Intake Secret as the sole Project selector and admission credential. This keeps client and relay configuration small while ensuring an unknown secret is rejected before persistence or investigation.
