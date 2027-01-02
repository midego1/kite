### Added

- Each domain on the Domains page now has a switch. While it is off, the domain sends and receives no mail, and everything else stays as it is. Kite asks first, and warns you when password reset mail depends on that domain.

  ![The Domains page with one domain switched on and one switched off](/changelog/2027-01-02-domain-switch.webp)

- The switch needs a [database update](https://github.com/midego1/kite/blob/main/docs/providers.md#switching-a-domain-off-and-on). Until you apply it every domain stays on. If you go back to an older version, domains that are off send and receive again.
