# Use one GitHub App identity

One Slopline process uses a single GitHub App ID and private key for every configured Source and Issue Repository. Each `source` and explicit `issues` configuration supplies the installation ID that grants its required access; the IDs may match when both repositories share an installation. A Unified Project inherits the Source Repository installation for issue operations. Every Source Repository requires authenticated App access in the initial scope, including public repositories; supporting anonymous source access or multiple GitHub App identities is deferred.
