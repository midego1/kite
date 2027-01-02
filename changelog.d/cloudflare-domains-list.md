### Added

- The Domains page now lists the domains on your Cloudflare account that are not in Kite yet. Choose Add to open the usual dialog with the name filled in; nothing is added until you confirm.

  ![The list of Cloudflare domains that are not added yet, below the connected domains](/changelog/2027-01-02-cloudflare-domains.webp)

### Changed

- Adding a domain that still receives its mail at another service now shows its current MX records and asks before replacing them. If they change in the meantime, Kite asks again.
- If Cloudflare already forwards a domain's other mail somewhere with a catch-all, Kite shows where it goes and asks before taking it over. Adding a subdomain leaves the main domain's catch-all alone.
- When you add a domain, Kite names the addresses whose own rule in Cloudflare keeps sending their mail elsewhere, and leaves those rules alone.
- Scripts that add a domain with such a catch-all through the API now have to agree to replacing it. See [Confirming MX records and the catch-all](https://github.com/midego1/kite/blob/main/docs/api.md#confirming-mx-records-and-the-catch-all).
