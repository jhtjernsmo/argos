# Security

Argos runs locally, makes no network requests and only reads files in the repository you point it at. It writes its index to your cache folder and, when you run `init`, agent config files in the repository.

If you find a way for Argos to read outside the repository, run unexpected commands through its hooks, or leak code anywhere, please report it privately through GitHub's [private vulnerability reporting](https://github.com/jhtjernsmo/argos/security/advisories/new) instead of a public issue. You will get an answer within a few days.
