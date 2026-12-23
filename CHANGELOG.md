# Changelog

This file records every notable change to the project.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.7.0] - 2026-12-23

### Added

- The `users.signOut` route. It accepts the user ID, the primary email, or an alias. An unknown key answers 404. It accepts `admin.directory.user.security` alone, and a token with `admin.directory.user` answers 403. It answers 204 without a body and changes no user field.
- The sign-out record of the control API. `GET /domains/{id}/sign-outs` reports the count and the last time for each user. A domain reset clears the record.
- The `roleAssignments.list` route. It accepts `userKey`, `includeIndirectRoleAssignments`, `maxResults`, `pageToken`, and `roleId`. A super admin or a delegated admin holds a direct assignment. A group role appears only when `includeIndirectRoleAssignments` is true. A group ID, group primary email, or group alias as `userKey` returns the assignments of that group.
- The fixture section `roleAssignments`. A role assignment belongs to a group and reaches its direct user members. An entry with `emptyFirstPage` returns an empty first page with a `nextPageToken`, and the role on page two. Fixture users keep both admin flags false. A fixtures file without the section stores the same four sections as 0.6.0.
- The `nonEditableAliases` field of the user resource. A user on a domain with an alias domain reads its address in the alias domain. The `fields` mask honors the field.
- The Account action rulings in `docs/calibration.md`, with the status `open` for each row.

### Changed

- The sign-out count and the group role tables appear on first use. A seed or fixture file without the new field keeps the database rows of 0.6.0. A kept 0.6.0 data directory serves the new routes.
- `groups.delete` removes the role assignments held by the group.

## [0.6.0] - 2026-12-05

### Added

- The per-user flag `isDelegatedAdmin`. The `users` and `deleted_users` tables hold `is_delegated_admin`, and a data directory of 0.5.0 gains the column when it opens and reads `false` for every user. A delete and an undelete keep the value. A fixture user accepts `"isDelegatedAdmin": true`, the default is `false`, and one fixture user can hold both flags.
- The `fields` mask of `users.list` and `users.get`. A mask that selects `isAdmin` and `isDelegatedAdmin` returns both flags with their `false` values, and a mask without them omits both.
- The seed rates `superAdmins` (default 2, a whole number from 0 to 20), `delegatedAdmins` (default 0.0075, from 0 to 0.05), and `adminsWithout2Sv` (default 0.1, from 0 to 1).
- The admin draw of `src/seed/admins.ts`. It runs last in `seedDomain`, after the opt-in scenario, from its own streams `admins/<seed>` and `admins-2sv/<seed>`, and it changes flag values only. It draws super admins from the active staff. It fills the delegated slots in this order: a suspended staff user when the staff holds one, the first drawn active super admin, then the remaining staff, active or suspended. At a delegated quota of 1 with suspended staff, the one delegated admin is suspended and no user holds both flags; from a quota of 2 both rules hold. With the opt-in scenario, it sets the two-step value of each admin, and a non-admin row keeps its scenario value. Without the opt-in scenario no user holds a two-step value, as in 0.5.0.
- The access rule of a delegated admin. The admin check of each call keeps reading `is_admin`, so a delegated admin gets no admin access in the mock. `makeAdmin` keeps writing `is_admin` only, and no route writes `isDelegatedAdmin`.
- The three rate properties of the configuration schema, with their rows in the configuration guide and the configuration reference.
- The Admin rulings in `docs/calibration.md`, with the status `open` for each row.

### Changed

- A generated tier with the default rates holds 2 more super admins from its active staff, `round(users × 0.0075)` delegated admins, and a different `enrolled_in_2sv` value on each admin. The user count and each `suspended` value stay those of 0.5.0, and every earlier seed stream keeps its order, so the names, addresses, OUs, devices, groups, and custom values stay those of 0.5.0.
- A data directory under `onStart: keep` keeps its flags of 0.5.0 until a reset. Its users read the new column as `false`, and the admin draw does not run on a kept domain.

## [0.5.0] - 2026-12-04

### Added

- Devices without a support date. The device row holds a nullable support date, and a null date omits `autoUpdateExpiration` and `autoUpdateThrough` from the list, the get, and each batch part. `osVersionCompliance` then follows the OS version alone. A fixture device accepts `"autoUpdateThrough": null`, and any other value keeps the date of its model.
- Devices that never synced. A fixture device accepts `"lastSync": null`, and its answer then omits `lastSync` with no telemetry report. An absent fixture value keeps the generated time. The `lastSync` sort and filter keep their answers for devices with a time.
- The seed rates `noSupportDate` and `neverSynced`. Each takes a share from 0 to 0.1, the default is 0, and each choice draws from its own `random.fork(...)`. A device that never synced holds no recent user and no activity time. Both shares at 0 seed the devices, the users, and the reports of 0.4.0, byte for byte.
- The `noSupportDate` and `neverSynced` properties of the configuration schema, with their rows in the configuration reference.
- The Fleet Status rulings in `docs/calibration.md`, with the status `open` for each row.

## [0.4.0] - 2026-11-16

### Added

- The five Directory schema routes on `customer/{customerId}/schemas`: `directory.schemas.list`, `directory.schemas.get`, `directory.schemas.insert`, `directory.schemas.update`, and `directory.schemas.delete`. `{schemaKey}` takes the schema ID or the schema name. Each route also runs as a batch part and names its faults. A reused schema name answers 412 `conditionNotMet`. An update ignores `If-Match`. A stale `If-Match` on a delete answers 412 `conditionNotMet`. A schema display name of 200 or more characters answers 400 `invalid`. A schema ID has 24 characters and ends in `==`.
- The scopes `admin.directory.userschema` and `admin.directory.userschema.readonly`, with the read, write, and read-write scope sets of the schema route table.
- The schema resource with the field defaults `multiValued` false, `indexed` true, and `readAccessType` `ALL_DOMAIN_USERS`, the 100-schema and 100-field limits, and the 500-character limit on a string value.
- Custom schema values on a user: `projection=custom` with `customFieldMask`, the values under `projection=full`, and `customSchemas` writes through `users.patch` and `users.update`. A `null` value deletes it on `users.update` and changes nothing on `users.patch`. A `customFieldMask` that names a missing schema answers 400 `invalid`. A write answer holds `customSchemas`.
- Queries on a searchable custom attribute: a `schemaName.fieldName` term beside the built-in fields, with `=`, `:`, and `:PREFIX*`. An unknown, a hidden, or a non-searchable attribute answers 400.
- The opt-in seed field `customSchemas`. It writes the three categories and the ten attributes of the baseline scenario, the values of the students and the staff, the archived flag, two-step verification, and the organizations of the staff. A domain without the field keeps the data of 0.3.0, byte for byte.
- The calibration rows for the custom attributes: the answers of live checks L2 and L3, the 412 on a stale `If-Match` of a delete, value removal on a schema removal, `null` on `users.update`, and the 400 on an unknown attribute.

### Changed

- A `users.patch` or a `users.update` body that holds `customSchemas` merges the values in the same transaction as the field sets.

## [0.3.0] - 2026-10-30

### Added

- Drive v3 on `www.googleapis.com`: `files.list`, the metadata read of `files.get`, and the media read of `files.get` with `Range`. The media read carries the route ID `drive.files.get.media`.
- Sheets v4 on `sheets.googleapis.com`: `spreadsheets.create`, `spreadsheets.get`, `spreadsheets.batchUpdate`, `spreadsheets.values.get`, and `spreadsheets.values.update` with `RAW`.
- The `drive.file` scope in the read-write scope set, and a per-user Drive file store. A token reads only the files that its subject owns or that a control grant names.
- Control routes below `/domains/{id}/drive`: seed a file, edit it, add a tab to it, delete it, grant a subject the files of a person, and refuse the Drive token of a subject with `invalid_grant` or `unauthorized_client`.
- The public Drive v3 and Sheets v4 discovery documents under `test/contract/discovery/`. `npm run test:contract` validates every new response against them.
- A `hang` fault on `drive.files.get.media` waits before the file lookup, so a deletion during the hold answers 404.
- The drive and sheets entries in `docs/reference/api-coverage.md`, and the Drive and Sheets rulings in `docs/calibration.md`.

### Changed

- The proxy, the CA, and the Campus Commander overlay serve `sheets.googleapis.com` beside the four hosts of 0.2.0.
- A data directory from 0.2.0 keeps its CA and receives a new server certificate for the fifth hostname. A client that trusts the old CA trusts the new leaf.

## [0.2.0] - 2026-10-16

### Added

- The seed specification field `primaryDomain`. It serves the given domain as the primary domain, and it derives the student domain and the alias domain under it. Use a domain that you control, because the seeded data holds addresses under it.
- The `primaryDomain` key of `schema/config.schema.json`, with its row in the configuration guide and the configuration reference.

### Changed

- A specification without `primaryDomain` still yields the seed data of 0.1.0, byte for byte. Every seeded value, the group IDs included, is unchanged.

## [0.1.0] - 2026-10-10

The first public release. It is not production ready: any 0.x release may change the configuration, the CLI, the API, or the image.

### Added

- Configuration files, environment variables, and command-line flags, with a published JSON schema.
- A CONNECT proxy that routes the four Google hostnames to the mock and refuses or tunnels every other target.
- The `admin-sdk-mock` command-line tool with `start`, `init`, `env`, `doctor`, `config validate`, and `token`. `mockctl` runs the same commands.
- A programmatic API with `startMock`, in-process installation, and TypeScript types.
- The control API requests `GET /info` and `POST /domains/{id}/tokens`.
- Fixtures for hand-written OUs, users, devices, and groups.
- The `empty` seed tier.
- Container image configuration: a mounted configuration file, the proxy port, the CLI on the path, and an `/out` directory that the `node` user owns.
- A GitHub action that starts the image and exports the client environment.
- Examples for Node, Python, curl, fixtures, and GitHub Actions.
- Documentation: guides, generated references, and a trust map.
- Package install tests, including an install from a Git clone, and coverage tests.
- `env`, `startMock().env()`, and the action export `NODE_USE_ENV_PROXY=1`, so Node's built-in `fetch` uses the proxy.
- The package exports `ConfigError` and `FixtureError`, and the `token()` options take `ttlSeconds`.

### Changed

- The license is the PolyForm Noncommercial License 1.0.0. Any noncommercial use is permitted. Commercial use is not licensed.
- `GET /health` answers `503` until every domain is ready. The image health check reads `MOCK_CONTROL_PORT` and allows 600 seconds to start.
- `compose/standalone.yml` tags its build `admin-sdk-mock:local`, so the build no longer replaces a pulled `ghcr.io/campuscommander/admin-sdk-mock:main`.

### Security

- With `passthrough` on, the proxy refuses local targets such as `127.0.0.1`, `localhost`, and `169.254.169.254`.
- `start` logs a `warning` event when a passthrough proxy listens on an address other than loopback.
- The action rejects a line break in its path and image inputs, and a port outside 1 to 65535.

### History

- Milestone 1 added Directory and Chrome Management reads.
- Milestone 2 added writes.
- Milestone 3 added groups.
