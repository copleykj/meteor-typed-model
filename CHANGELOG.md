# Typed Model Change Log

## v2.3.0

**Security release. Two vulnerabilities in the enforcement of client
(untrusted) writes, both present since the features shipped — `denyUntrusted`
in 1.1.0, the validation deny rule in 2.0.0 — and both reachable by any client
that can write to a collection at all. Upgrade if your app lets clients write
to a Model collection directly (allow/deny rules rather than Meteor methods).**

Neither bug affects server-side writes, and neither affects collections a
client cannot write to: Meteor's deny rules only run for client-initiated
(DDP) operations, so an app that routes every write through Meteor methods was
never exposed. `attachValidator: true` limited the second bug to what the
database validator would also accept.

They were found by an adversarial review of a consuming app that pushed real
probes through `_validatedUpdateAsync` — the entry point Meteor itself uses
for a browser's `update` message. The package's own tests had never exercised
it, which is how both survived: every existing `denyUntrusted` test either
asserted on the *schema* (which fields are protected) or called through code
paths that are trusted by definition. `tests/unit/ClientWritePath.test.ts`
closes that gap.

### Security fixes

- **`denyUntrusted` could be switched off by the client it was protecting
  against.** The protected-field deny rule accepted a marker key
  (`_meteortypedmodelTrusted`) in the incoming document/modifier as proof that
  the write came from trusted code, and skipped every protected-field check
  when it was present. The marker travelled inside the client's own payload,
  so any client could include it and then write **every** protected field:
  roles and permission flags, ownership and tenancy keys, counters, balances,
  workflow-stage fields, audit timestamps — anything wrapped in
  `denyUntrusted()`, on any document it was allowed to update at all
  (including its own).

  The marker existed for a real reason: `Model.insertAsync()` /
  `updateAsync()` parse before writing, and that parse materializes
  schema-managed fields — `updatedAt`, `createdBy`, defaults — which are
  themselves protected. A trusted client write therefore *had* to be able to
  carry protected fields. That is no longer true, and nothing in a payload is
  trusted any more:
  - The Model methods now **strip** protected fields from a write before it
    leaves the client, rather than marking them as blessed.
  - The **server** fills those fields back in, in the validation deny rule,
    from the same parse the server's own write methods use. A client's value
    for a protected field is never stored — not preferred, not compared,
    never stored.
  - The protected-field deny rule now refuses **any** protected field from a
    client, with no bypass. A `_meteortypedmodelTrusted` key arriving from an
    older client bundle is stripped so it can't be persisted, and is
    otherwise ignored.

  *Consequences worth knowing:* client-initiated writes now get their
  timestamps and user IDs from the server clock and the DDP connection's
  `userId`, not from the browser (previously a client could choose both).
  Client writes that go through the collection directly rather than through a
  Model method now get their schema-managed protected fields populated too,
  where before those fields were simply absent.

- **Client update modifiers were not validated.** The validation deny rule
  parsed the whole modifier against the relaxed *document* schema. A
  modifier's top-level keys are operators (`$set`, `$inc`, …) — unknown keys
  on the loose object relaxation produces — so no field of the schema was
  ever exercised (each parsed `undefined`, which every relaxed schema
  accepts) and the parse always succeeded. Anything a client could put in a
  `$set` was written: strings past their `.max()`, numbers where the schema
  says string, a string where the schema says array, fields not in the schema
  at all.

  Client modifiers now go through `parseMongoModifierAsync`, the same
  modifier-aware path the server's write methods use: it distinguishes the
  operators, resolves dotted keys against subdocument schemas, and parses
  each operand against the field's own schema. Three additions on top of it,
  all for the client path only:
  - **Off-schema paths are rejected.** Neither parse can see them (a zod
    object *strips* unknown keys instead of rejecting them, and the relaxed
    schemas are deliberately loose), so `$set`/`$unset` keys and the keys of
    an inserted document are checked against the schema separately. A path
    the check cannot resolve is treated as known — this gate is for typos and
    injected fields, and must not lock an app out of its own collection.
  - **`$unset` is checked.** It is the one operator with no value to parse, so
    what it would leave behind is checked instead: a client cannot unset a
    field the schema requires, defaults, or auto-manages.
  - **Client inserts are validated in insert context** (`IsInsert`), so the
    document is checked against what the schema would actually produce for an
    insert, and validated asynchronously (async refinements now work).

  *Behavior change:* a client modifier using an operator this package cannot
  parse — `$pop`, `$bit`, `$currentDate`, `$rename` — is now rejected with a
  validation error rather than written unvalidated. This matches what
  `Model.updateAsync()` has always done on the server (`Unknown modifier
  $pop`). Apps whose clients write those operators through the collection
  directly need a Meteor method instead.

### Notes

- Partial updates, dotted paths into subdocuments, `$inc`/`$push`/`$addToSet`
  operand parsing, and `default`/`prefault`/`catch` materialization on
  upsert-inserts are all unchanged — the 2.2.0 regression suite plus new
  client-path coverage for each.
- A client-initiated `upsert` was, and remains, refused by Meteor itself on
  any collection with allow/deny rules (which is every Model collection), so
  the `$setOnInsert` half of the marker was never reachable from a browser.
- `Model.updateAsync()` on the client now returns `0` without writing when
  stripping protected fields leaves nothing to write (an update whose only
  content was a materialized `updatedAt`).
- `schemaKnowsPath(schema, path)` is exported for apps that want the same
  off-schema check for their own client-facing paths.

## v2.2.0

Three bugs found in production use on 2.1.0 — two of them silent data loss
in update modifiers, one an index misconfiguration that wedged every write —
plus the fallout found while fixing them.

### Fixes

- **`.prefault()` no longer overwrites stored subdocuments on unrelated
  updates.** ([#2](https://github.com/copleykj/meteor-typed-model/issues/2))
  zod 4 gives `.prefault()` its own def type, which `relaxSchema` had no
  case for, so the *live* prefault schema ended up in the schema used to
  parse update modifiers. The top-level parse evaluates every key in the
  shape, including keys the modifier doesn't carry, so the prefault
  materialized its value out of `undefined` and that value rode along in
  `$set` — silently replacing the stored subdocument on every unrelated
  update. Prefault values are now materialized only under insert/upsert,
  like `.default()`. Because a prefault value is an *input* value it is
  still fed through the schema, so nested defaults inside a prefaulted
  subdocument continue to materialize on upsert-inserts.
- **`.catch()` had the same bug and is fixed the same way.** An absent key
  tripped the catch, which materialized `catchValue` into `$set` and reset
  the stored field. It now fires only for a value the modifier actually
  carried — while still materializing on insert and upsert-insert, where a
  strict insert would also produce the catch value.
- **A dotted `$set` into a wrapped subdocument no longer fails validation.**
  `relaxSchema` now recurses through the wrapper types zod 4 exposes —
  `optional`, `nonoptional`, `nullable` (and `.nullish()`), `readonly`,
  `catch`, `lazy`, `.transform()` chains and `z.preprocess()` — instead of
  returning them with a *strict* inner object that rejected the partial
  document a dotted update produces. Codecs are the exception, and are left
  alone: rebuilding one as a plain pipe would drop its encode direction.
  `.transform()` chains keep their previous behavior for absent values, so
  the auto-managed timestamp/user types — whose transforms are meant to run
  on `undefined` — are unaffected.
  - *Side effect:* a wrapped subdocument is relaxed to a `looseObject`, as
    an unwrapped one already was, so a `$set` carrying unknown keys inside
    an optional or nullable subdocument is now accepted by the application
    layer. `attachValidator` still rejects it at the database layer.
  - *Side effect:* `optional(catch)` — `z.enum([…]).catch("draft").optional()`
    — now gets its catch value on an upsert-insert, where a strict insert
    leaves the field absent (zod's `ZodOptional` drops a `ZodCatch` result,
    but not a `ZodDefault` one). The value is a valid, type-correct one for
    the field; matching zod exactly here would mean re-introducing the
    `.optional()` wrapper that loses defaults on upsert-inserts.
- **Recursive schemas survive relaxation.** Recursing through the wrappers
  meant zod 4's getter idiom (`get child() { return Node.optional() }`)
  reached itself again and blew the stack at Model construction;
  `relaxSchema` now tracks in-progress relaxations and closes the cycle with
  a deferred `z.lazy()`.
- **Wrapped defaults are no longer lost on upsert-inserts.** zod's
  `handleOptionalResult` discards a parse payload carrying the `fallback`
  flag that every transform sets, so a `ZodOptional` anywhere above a
  relaxed `default` (which is a transform) silently dropped it from
  `$setOnInsert` — `upsertAsync` created documents missing fields
  `insertAsync` fills in, with no validation error anywhere because the
  schema still *accepts* the missing field. Relaxation no longer re-wraps
  inner schemas in `.optional()`; every branch already accepts `undefined`.
- **Dotted paths two or more levels deep no longer throw "Unable to traverse
  schema type pipe".** `getSchemaForField` peels wrapper types before
  looking up a field — a relaxed `default`/`prefault` is a `ZodPipe`.
- **`$setOnInsert` no longer conflicts with a dotted `$set`.**
  De-confliction now drops a `$setOnInsert` key whose path overlaps a path
  in another operator, not only an identical one; `$set {"cfp.paused"}`
  alongside `$setOnInsert {"cfp"}` made MongoDB reject the whole modifier
  with "Updating the path 'cfp' would create a conflict at 'cfp'". The rule
  is segment-based, so siblings (`cfpNotes`) are unaffected. Note that this
  also applies to a `$setOnInsert` key *you* supplied: the `$setOnInsert`
  side always gives way, since MongoDB would reject the pair either way.
- **A conflicting `addIndex` no longer fails with a generic error.**
  Redefining an existing index key (same keys, different options) makes
  MongoDB throw `IndexKeySpecsConflict`, and that rejection was re-raised on
  every write, so unrelated methods failed with Meteor's generic "An error
  occurred when creating an index…". Conflicts are now logged once — naming
  the index and the collection, and spelling out the
  `db.<collection>.dropIndex("<name>")` remedy — and recorded on
  `model.indexErrors`. Writes continue only when the index already in place
  enforces what was declared (`unique`, `sparse`, `partialFilterExpression`
  and `expireAfterSeconds` all match, so the difference is cosmetic — a
  name, typically). If any of them differs, the declared index is *not* in
  force and writes keep rejecting: a `unique` declaration landing on a
  non-unique index would leave the constraint silently unenforced, which is
  worse than a loud failure. Other index-creation failures (a `unique` index
  that can't be built over existing duplicates, say) fail closed the same
  way, now with a message that names the collection and the index.
- **A schema that throws while being probed is no longer silently skipped.**
  `relaxSchema` probes each schema with `undefined` once, at Model
  construction, outside any operation context — so a transform that depends
  on that context (`v => v ?? Meteor.userId()`) threw during the probe and
  the schema was classified as rejecting `undefined` forever, quietly never
  running again. The probe now distinguishes "parsed, with issues" from
  "threw": zod's async-parse marker (`z.promise`, async refinements) is
  treated as rejecting `undefined`, any other throw as accepting it — the
  probe reached the schema's own code, so it does process `undefined` — and
  both warn.

### Features

- **`addIndex` accepts a `name` option.** It was silently dropped by the
  allowed-options filter, so MongoDB's auto-generated name always won and a
  conflicting index could only be resolved by hand.
- **`model.indexErrors`** records index creations that failed, so an app can
  report index misconfiguration without scraping the console.
- **`defaultIndexName` and `isIndexConflictError`** are exported for apps
  that want to classify or report index problems themselves.

## v2.1.0

Fixes found building a production app (Posium) on 2.0.0 — three result-type
bugs, one validator/runtime inconsistency, and `addIndex` doing nothing.

### Features

- **`addIndex` now creates indexes** (server), matching what the docs always
  claimed. Creation starts immediately (`createIndexAsync` is idempotent) and
  every write method awaits pending creations first, so `unique` constraints
  are in force before the first write — the same race-avoidance pattern as
  `attachValidator`. On the client the specification is still only recorded
  on `model.indexes`.
- **Async allow/deny rules are now typed.** Meteor 3's allow-deny awaits
  promise-returning rules; `InsertRule`/`UpdateRule`/`RemoveRule` now return
  `boolean | Promise<boolean>`, so role checks and other async authorization
  work without casts.

### Fixes

- **Optional fields no longer type as `never` on unprojected queries.**
  `AllFieldsOf<T>` was a homomorphic mapped type, so an optional field's
  projection entry was `1 | undefined` and failed `SelectedFields`' `extends
  1` test. It now strips the optional modifier (`-?`); optional fields type
  as `T[K]` (which still includes `undefined`).
- **Operator-queried selector fields no longer type as `never`.**
  `SelectorToResultType` narrowed with `S[K] extends T[K] ? S[K] : never`,
  which collapsed any field queried with an operator (`{$lte: 0}`,
  `$elemMatch`, …). The fallback is now the field's own type; literal
  narrowing (`{status: "active"}` → `status: "active"`) is unchanged.
- **`withCommon` + `attachValidator` no longer rejects system-context
  writes.** `createdBy`'s runtime transform explicitly resolves `undefined`
  when there is no ambient user (startup seeds, cron jobs, tests), but its
  generated `$jsonSchema` entry was marked required — the DB validator
  forbade what the runtime permitted. The required flag is removed, a `null`
  `Meteor.userId()` now coalesces to `undefined` instead of storing `null`
  (matching `updatedUser`), and `createdBy`'s inferred type is the honest
  `string | undefined` (it was cast to `string`, hiding exactly these
  failures). *Type-level change: code that assumed `createdBy: string` may
  need a narrowing check — hence a minor, not patch, release.*

### Documentation

- `denyUntrusted` marks schemas **in place** — README now warns against
  applying it to shared schema constants.
- Corrected the supported update-modifier list (`$pop`, `$currentDate`,
  `$bit`, `$rename` throw `Unknown modifier`; they were documented as
  supported).
- Corrected `upsertAsync` docs: no `bypassSchema` option (upserts cannot
  bypass validation), and both fields of the result are optional.

## v2.0.0

### Breaking Changes

- **Zod 4 required.** The package now targets Zod 4 (`^4.0.0`, tested against 4.4.3) and no longer
  supports Zod 3. All schema introspection (schema relaxation for updates, MongoDB JSON Schema
  generation, `denyUntrusted` field extraction, schema policy validation) was rewritten against
  Zod 4's internals (`_zod.def`, the new checks system, `ZodPipe` transform chains).
  - Apps must upgrade their own schemas to Zod 4. See the official
    [Zod migration guide](https://zod.dev/v4/changelog) — notably `.default()` now short-circuits
    (use `.prefault()` for Zod 3 behavior), and `z.record()` requires an explicit key schema.
  - Public type signatures are preserved: `ModelType`, `Selector`, `FieldsOf`, `ModelResultType`,
    and the inferred input/output types of all CRUD and query methods work as before (verified by
    the compile-time type assertion suite).
  - Deprecated-but-supported Zod 4 APIs (`z.string().email()`, `z.nativeEnum()`, `.passthrough()`)
    continue to work in schemas passed to this package.
  - New Zod 4 string formats that carry a regex pattern (e.g. `z.string().startsWith()`,
    `.lowercase()`) are now representable in generated MongoDB JSON Schema validators.

### Features

- **NEW**: Opt-in database-level validation via `attachValidator: true`
  - Generates a MongoDB JSON Schema validator from your Zod schema and attaches it to the collection
  - Uses `createCollection` for new collections, `collMod` for existing ones
  - Enforces `validationLevel: 'strict'` and `validationAction: 'error'`
  - Defense-in-depth: writes that bypass Meteor entirely (`rawCollection()`, admin tools, other services) are still validated
  - Server-only; ignored on the client
  - Write methods await attachment internally, so there is no race between construction and the first operation
  - `bypassSchema` bypasses the database layer too, via `bypassDocumentValidation: true`
  - See [Database-Level Validation](README.md#database-level-validation)

### Bug Fixes

- **FIX**: The internal `_meteortypedmodelTrusted` marker is no longer persisted into MongoDB documents.
  The marker is stripped by deny rules, which only run for client-initiated writes, so every server-side
  `insertAsync`, `updateAsync`, and `upsertAsync` was writing it into the stored document. It is now only
  added on the client, where the deny rules that consume it actually run.
- **FIX**: The `zod` peer requirement was pinned to `3.23.x`, which failed the version check against
  any newer zod. It is now `^4.0.0`, matching the Zod 4 requirement above.
- **FIX**: `find()`, `findOne()`, and `findOneAsync()` called **without** a field projection now
  return the full document type. Previously the projection type parameter fell back to its
  `FieldsOf` constraint, which resolved every field in the result type to `never` — silently
  removing type safety from unprojected queries. Projected queries are unchanged and still narrow
  the result to the selected fields.
- **FIX** ([#1](https://github.com/copleykj/meteor-typed-model/issues/1)): Wrapping an existing
  collection typed independently of the schema — most notably `Meteor.users` — did not compile.
  The constructor's `collection` parameter was typed `Mongo.Collection<z.output<Schema>>`, and
  since the `Collection` generic is invariant, `Mongo.Collection<Meteor.User>` was never
  assignable to it. The parameter is now `Mongo.Collection<any>` (as `docs/API.md` always
  documented); the Model's own schema typing governs everything from there. The README's
  "Working With Existing Collections" example was also corrected: it used `z.string()` for
  `username`, which violates the non-empty-string policy and made Model construction throw.

### Testing

- **FIX**: The 32 client-side tests were silently not running (reported as `0 passing`). The shared test
  entry point pulled suites in with dynamic `import()`; on the client those are fetched over DDP and did
  not resolve until after the test driver had finished, so no tests were ever registered. Split into
  per-architecture entry points (`tests/server.ts`, `tests/client.ts`) using static imports.
- Add `tests/unit/DatabaseValidation.test.ts` covering opt-in behavior, `createCollection`/`collMod`
  attachment paths, both validation layers, `bypassSchema`, attachment-failure handling, and
  marker-leak regressions for insert, update, and upsert
- Add compile-time type assertions locking in the public type contract: `updateAsync`/`upsertAsync`
  return types, full-document result types for unprojected `find`/`findOneAsync`, field-projection
  narrowing, `withCommon` output types, and input-side omission of system-managed fields
- Add regression coverage for the typing collapse reported on the Meteor forums when using v1.x
  with zod 4 installed (v1's three-parameter `z.ZodObject<Shape, UnknownKeys, Catchall>` references
  don't resolve against zod 4's two-parameter `ZodObject`, so `withCommon` results and
  `insertAsync`'s `doc` parameter degraded to `any`): `@ts-expect-error` assertions now prove the
  `doc` parameter rejects wrong field types, missing required fields, and unknown fields, for both
  plain and `withCommon` schemas
- Test suite now at **144 tests** (112 server + 32 client)

## v1.0.0 (2025-11-10)

**🎉 First stable release!**

### Security

- **NEW**: Add `denyUntrusted()` helper to protect fields from client modifications
  - Prevents privilege escalation attacks (e.g., clients setting `isAdmin: true`)
  - Uses Meteor's `deny()` system for defense-in-depth security
  - Works even if underlying collection is accessed directly
  - Automatically protects timestamp and user tracking fields in schema helpers
  - See [Custom Types - denyUntrusted](docs/CUSTOM_TYPES.md#denyuntrusted) for details

### Documentation

- Add comprehensive documentation suite:
  - [API Reference](docs/API.md) - Complete Model class API
  - [Custom Types](docs/CUSTOM_TYPES.md) - All built-in types with examples
  - [Schema Helpers](docs/SCHEMA_HELPERS.md) - Composition patterns
  - [Type System](docs/TYPE_SYSTEM.md) - TypeScript type inference
  - [Best Practices](docs/BEST_PRACTICES.md) - Security, performance, patterns
  - [Advanced Usage](docs/ADVANCED.md) - Custom types, edge cases
  - [Troubleshooting](docs/TROUBLESHOOTING.md) - Common issues
  - [Migration Guide](docs/MIGRATION.md) - From collection2/simple-schema

### Testing

- Add comprehensive test coverage: **116 tests** (84 server + 32 client)
  - Server-side unit tests for all Model operations
  - Client-side tests for `denyUntrusted` protection (via Playwright)
  - Client-side tests for Model method protection (`Model.insertAsync()`, `Model.updateAsync()`)
  - Schema validation and transformation tests
  - Allow/deny rule integration tests
  - Collection2-style automatic validation deny rules

### Features

- Support for nested protected fields (dot notation)
- Auto-protect timestamp and user fields in `withTimestamps`, `withUsers`, and `withCommon`
- Clear error messages for field protection violations

## v0.0.5 (2024)

- Update README with improved examples and documentation
- Initial test suite migration from JollyRoger project

## v0.0.4

- (Version skipped - no v0.0.4 release)

## v0.0.3

- **Breaking Change**: Change `Model` class constructor to accept configuration object instead of positional parameters
  - Old: `new Model(name, schema, idSchema?)`
  - New: `new Model({ name, schema, idSchema?, collection? })`
- Add `collection` configuration option to allow passing an existing collection (e.g., `Meteor.users`)
- Update CHANGELOG format

## v0.0.2

- Remove PrettifyType since it mangles types when fields key isn't present
- Fixes for documentation and tests

## v0.0.1

- Initial release
- Core Model class with Zod schema validation
- TypeScript type inference for queries and updates
- Custom types (stringId, timestamps, user tracking, etc.)
- Schema helpers (withCommon, withTimestamps, withUsers)
- MongoDB update operator support
- Index management
