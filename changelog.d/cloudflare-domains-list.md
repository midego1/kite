### Added

- The Domains page now lists the domains on your Cloudflare account that are not in Kite yet. Choose Add to open the usual dialog with the name filled in; nothing is added until you confirm.

  ![The list of Cloudflare domains that are not added yet, below the connected domains](/changelog/2027-01-02-cloudflare-domains.webp)

### Changed

- Adding a domain that still receives its mail at another service now shows its current MX records and asks before replacing them. If they change in the meantime, Kite asks again.
