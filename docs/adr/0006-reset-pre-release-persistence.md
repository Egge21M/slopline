# Reset pre-release persistence for Projects

Introducing Projects changes report identity, deduplication, attempts, publications, relay cursors, and repository audit data. Because Slopline has not been released, existing SQLite databases are disposable and the Project-aware schema replaces the current initial schema without migrating old rows or assigning them to an invented default Project. The new store persists only validated normalized Accepted Report content; it never stores the secret-bearing Submission or a second formatting-preserving report copy.
