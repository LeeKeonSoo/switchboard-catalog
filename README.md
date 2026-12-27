# Switchboard catalog

Signed public discovery metadata for agent skills and MCP servers. Listings include third-party software. Check the original repository, version and permissions before installation. Listing does not constitute a safety endorsement.

Every six hours the workflow checks delivery. When the signing key is configured, it collects public sources and publishes a new signed revision. Without a key it only verifies the existing release. The signed manifest is in [v1/catalog](v1/catalog), the aggregate collection report is in [v1/quality.json](v1/quality.json), and [publisher.pub](publisher.pub) contains the public verification key. The manifest references immutable data objects by SHA-256. No account or installation data is received from the desktop application by the collector.
