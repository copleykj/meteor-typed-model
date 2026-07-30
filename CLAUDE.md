# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Meteor package that provides a Zod-validated, type-safe wrapper around Meteor's `Mongo.Collection`. The package enables runtime validation of MongoDB documents using Zod schemas while maintaining full TypeScript type safety. Extracted from the [JollyRoger](https://github.com/deathandmayhem/jolly-roger) project by Evan Broder.

**Zod version:** Requires Zod 4 (`^4.0.0`) as of v2.0.0. All schema introspection is written against zod 4 internals: walkers switch on `_zod.def.type` string discriminators (typed via `z.core.$ZodTypes`), checks live in `def.checks` with `_zod.def.check` kinds, `.transform()` chains are `ZodPipe` (`def.in`/`def.out`), and `ZodError` does not extend `Error` (see `tests/lib/assertRejectsWithZodError.ts`).

## Development Commands

### Build and Type Checking
```bash
# Type check the TypeScript code
npx tsc --noEmit

# Lint the code
npx eslint .
```

### Meteor Package Management
This is a Meteor package, so testing/usage requires a Meteor project environment:
```bash
# In a Meteor app that uses this package
meteor test-packages typed:model
```

## Architecture

### Core Components

**Model Class** (`src/model.ts:424-643`)
- Central class that wraps `Mongo.Collection` with Zod schema validation
- Constructor accepts: `{ name, schema, idSchema?, collection? }`
- Provides async CRUD methods: `insertAsync`, `updateAsync`, `upsertAsync`, `removeAsync`, `findOneAsync`
- Handles both insert and update validation using context-aware transforms
- Supports bypassing schema validation with `bypassSchema` option
- Maintains index specifications via `addIndex` method

**Schema Validation Strategy**

The validation system uses Meteor's `EnvironmentVariable` to track operation context:
- `IsInsert` - Set during insert operations
- `IsUpdate` - Set during update operations (including $set operations)
- `IsUpsert` - Set during upsert operations

These context flags enable conditional transforms in custom types (e.g., `createdAt` only set on insert, `updatedAt` set on insert/update).

**Schema Relaxation** (`src/model.ts:46-108`)
The `relaxSchema` function converts strict Zod schemas into relaxed versions for update operations:
- Makes all fields optional
- Removes length requirements on arrays
- Handles MongoDB update operators ($set, $push, $addToSet, etc.)
- Applies defaults/transforms only when appropriate based on operation context

**MongoDB Update Parsing** (`src/model.ts:182-304`)
`parseMongoModifierAsync` handles complex MongoDB update modifiers:
- Recursively parses dot-notation field paths
- Applies schema validation to nested fields
- Handles all MongoDB update operators
- De-conflicts $setOnInsert with other operators

**JSON Schema Generation and Database Validation** (`src/generateJsonSchema.ts`, `src/model.ts`)

The Model class can optionally attach MongoDB JSON Schema validators to collections for database-level validation:
- **Opt-in feature:** Enable with `attachValidator: true` in Model constructor
- Validators generated from Zod schemas via `generateJsonSchema()`
- Attached asynchronously during Model construction (server-side only)
- Handles both new collections (`createCollection`) and existing collections (`collMod`)
- Provides defense-in-depth: validation at both application and database layers
- CRUD operations automatically wait for validator attachment (no race conditions)

Example usage:
```typescript
const Users = new Model({
  name: 'users',
  schema: UserSchema,
  attachValidator: true  // Enable database-level validation
});
```

Supported schema features:
- All Zod types (objects, arrays, unions, intersections, etc.)
- String validations (min, max, regex, email, UUID, URL)
- Number validations (gt, lt, int, multipleOf)
- Custom types via `attachCustomJsonSchema`

### Schema Helpers

**CustomTypes** (`src/customTypes.ts`)
Pre-defined Zod types with automatic behavior:
- `stringId` - Auto-generated MongoDB ID
- `foreignKey` - Reference to another document
- `createdTimestamp` / `updatedTimestamp` - Auto-managed timestamps
- `createdUser` / `updatedUser` - Auto-populated user IDs
- `nonEmptyString` - String with min length 1
- `allowedEmptyString` - Explicitly allows empty strings
- `deleted` - Boolean soft-delete flag
- `uint8Array`, `portNumber`, `snowflake` - Specialized types
- **`denyUntrusted`** - Wrapper to prevent client-side modifications (see Security section below)

**Schema Composition Helpers**
- `withCommon` (`src/withCommon.ts`) - Adds both timestamp and user tracking fields
- `withTimestamps` (`src/withTimestamps.ts`) - Adds `createdAt` and `updatedAt`
- `withUsers` (`src/withUsers.ts`) - Adds `createdBy` and `updatedBy`

These helpers work with both `ZodObject` (via `.extend()`) and other schema types (via `.and()`).

### Type System

**Key Type Exports**
- `ModelType<M>` - Extracts the output type from a Model instance
- `Selector<T>` - Union type for MongoDB selectors (object, string ID, or ObjectID)
- `FieldsOf<T>` - Creates field projection type with 1/0 values
- `ModelResultType<T, S, F>` - Infers result type based on selector and field projection

**Type Inference**
The package provides sophisticated type inference:
- Field projections properly narrow return types
- Selectors with specific `_id` values type the result accordingly
- Input types use `z.input<Schema>` for flexible accepts
- Output types use `z.output<Schema>` for strict guarantees

## Package Structure

- `exports.ts` - Main package entry point, re-exports all public APIs
- `package.js` - Meteor package definition (versions, dependencies)
- `check-versions.ts` - Runtime dependency version checking
- `src/types/meteor.d.ts` - TypeScript type augmentations for Meteor

## Important Constraints

1. **Empty String Validation**: By default, string fields must not accept empty strings unless using `allowedEmptyString`. This is validated in `src/validateSchema.ts:60-71`.

2. **No Transforms in Queries**: Query methods (`find`, `findOne`, `findOneAsync`) don't allow transforms to keep types manageable.

3. **Full Documents as Modifiers**: Update operations reject full document replacements - only MongoDB update modifiers are accepted. This ensures transforms work correctly.

4. **Schema Validation**: All schemas are validated on Model construction to ensure they meet package requirements (e.g., no empty strings).

5. **Index Options**: Only specific MongoDB index options are supported: `unique`, `sparse`, `partialFilterExpression`, `expireAfterSeconds` (see `src/model.ts:341-346`).

## Security

### Client-Side Validation with `denyUntrusted`

The `denyUntrusted` helper prevents untrusted (client-side) code from modifying protected fields, similar to collection2/simple-schema's `denyUntrusted` custom validator. This is essential for security-sensitive fields that should only be set by server-side code.

**Implementation:** Protection is enforced via Meteor's `deny()` system, which means it works even if the underlying collection is accessed directly (not through Model methods). The deny rules are automatically registered when the Model is constructed.

**A client write may never carry a protected field (2.3.0).** The client-side
Model methods parse before writing, and that parse materializes schema-managed
fields (`updatedAt`, `createdBy`, defaults) which are themselves protected — so
they are *stripped* from the write on the client, and the server recomputes them
from the schema in the validation deny rule (`materializeProtectedFieldsIntoDoc`
/ `materializeProtectedFieldsIntoModifier`). The protected-field rule therefore
refuses every protected field a client sends, unconditionally. Do not
reintroduce an in-payload trust signal of any kind: 2.2.0 and earlier honored a
`_meteortypedmodelTrusted` key in the document/modifier, which travelled inside
the client's own data and let any client write every protected field. The key is
now only ever stripped.

**Basic Usage:**
```typescript
import { Model, CustomTypes } from 'meteor/typed:model';
const { denyUntrusted, stringId, nonEmptyString } = CustomTypes;

const UserSchema = z.object({
  _id: stringId,
  username: nonEmptyString,
  email: nonEmptyString,
  // Security-sensitive fields protected from client modifications
  isAdmin: denyUntrusted(z.boolean().default(false)),
  role: denyUntrusted(z.enum(['user', 'moderator', 'admin']).default('user')),
  permissions: denyUntrusted(z.array(nonEmptyString).default([])),
  // Optional protected fields
  apiKey: denyUntrusted(nonEmptyString.optional()),
});

const Users = new Model({ name: 'users', schema: UserSchema });
```

**Behavior:**
- **Server (trusted) code**: Can set any value for protected fields via Model methods or direct collection access
- **Client (untrusted) code**:
  - Cannot set protected fields (Meteor.Error thrown with code 'untrusted-field-modification')
  - Must omit protected fields (will use default values or remain undefined)
  - Cannot circumvent by calling collection methods directly (deny rules still apply)

**Common Use Cases:**
1. **Authorization flags**: `isAdmin`, `isVerified`, `isBanned`
2. **Role/permission fields**: `role`, `permissions`, `accessLevel`
3. **System metadata**: `internalId`, `flags`, `status`
4. **Audit fields**: Custom audit fields beyond the auto-managed ones
5. **API credentials**: `apiKey`, `secretToken`

**Example - Preventing Privilege Escalation:**
```typescript
// Client attempts to make themselves an admin
try {
  await Users.insertAsync({
    username: 'hacker',
    email: 'hacker@example.com',
    isAdmin: true,  // ⚠️ This will be rejected!
  });
} catch (error) {
  // Error: "This field cannot be modified from untrusted code"
}

// Correct client usage - omit protected field
await Users.insertAsync({
  username: 'normaluser',
  email: 'user@example.com',
  // isAdmin omitted - will use default value (false)
});

// Server can set protected fields
if (Meteor.isServer) {
  await Users.insertAsync({
    username: 'admin',
    email: 'admin@example.com',
    isAdmin: true,  // ✅ Allowed on server
  });
}
```

**Auto-Protected Fields in Schema Helpers:**
- **`withUsers`**: Automatically protects **both** `createdBy` and `updatedBy` fields
- **`withTimestamps`**: Automatically protects **both** `createdAt` and `updatedAt` fields
- **`withCommon`**: Automatically protects all four fields (createdAt, updatedAt, createdBy, updatedBy)

All system-managed fields are automatically wrapped with `denyUntrusted` when using schema helpers:
```typescript
import { SchemaHelpers, CustomTypes } from 'meteor/typed:model';
const { withCommon } = SchemaHelpers;
const { nonEmptyString } = CustomTypes;

// All four fields are automatically protected
const MySchema = withCommon(z.object({
  name: nonEmptyString,
  email: nonEmptyString,
}));

// createdAt, updatedAt, createdBy, updatedBy are all protected automatically
const MyModel = new Model({ name: 'myCollection', schema: MySchema });
```

**MongoDB Update Operators:**
Protected fields work with all MongoDB update operators when called from server code:
```typescript
// Server-side updates of protected fields
await Users.updateAsync(userId, {
  $set: { role: 'admin' },  // ✅ Allowed on server
});

await Users.updateAsync(userId, {
  $push: { permissions: 'manage-users' },  // ✅ Allowed on server
});

await Users.updateAsync(userId, {
  $unset: { apiKey: '' },  // ✅ Allowed on server
});
```

**Technical Notes:**
- Protection enforced via **Meteor's `deny()` system**
- Deny rules automatically registered in Model constructor
- Works even if collection is accessed directly (not through Model methods)
- Field paths extracted by walking Zod schema during Model construction
- Supports nested field paths (e.g., `metadata.internalFlag`)
- Handles all MongoDB update operators (`$set`, `$push`, `$unset`, etc.)
- Compatible with Meteor Methods (server-side code, treated as trusted)
- **Server-side direct calls bypass deny rules** (as designed by Meteor)
- **Client-initiated operations (via DDP) trigger deny rules** and are blocked
- `bypassSchema` option skips Zod validation but deny rules still apply (unless called from server)
- Client-initiated **update modifiers** are validated through
  `parseMongoModifierAsync` (the same path the server's write methods use), plus
  three client-only gates: off-schema paths are rejected (`schemaKnowsPath` —
  neither parse can see them, since zod objects strip unknown keys and the
  relaxed schemas are loose), `$unset` of a field the schema fills in is
  rejected, and an operator the package cannot parse (`$pop`, `$bit`,
  `$currentDate`, `$rename`) is rejected rather than written unvalidated

**Migration from collection2/simple-schema:**
```typescript
// simple-schema (old)
const UserSchema = new SimpleSchema({
  isAdmin: {
    type: Boolean,
    defaultValue: false,
    custom: SimpleSchema.denyUntrusted,
  },
});

// typed:model (new)
const UserSchema = z.object({
  isAdmin: denyUntrusted(z.boolean().default(false)),
});
```

## Database-Level Validation Behavior

### When enabled (`attachValidator: true`)

- Documents validated at **two layers**: Application (Zod) + Database (MongoDB JSON Schema)
- Invalid documents rejected before reaching MongoDB (Zod validation runs first)
- Additional safety net if collection accessed directly (bypassing Model methods)
- Uses strict validation level: all inserts and updates validated

### Validation Flow

1. **Application layer (Zod):** Runs in Model CRUD methods (`insertAsync`, `updateAsync`, etc.)
   - Provides detailed, user-friendly error messages
   - Applies transforms and defaults
   - Validates before data reaches MongoDB

2. **Database layer (MongoDB JSON Schema):** Runs at MongoDB server level
   - Enforces validation even if collection accessed directly via `rawCollection()`
   - Catches invalid data from other sources (direct MongoDB clients, admin tools)
   - Defense-in-depth security

### Bypassing validation

The `bypassSchema` option on write operations (`insertAsync`, `updateAsync`) bypasses both validation layers:
1. Zod schema validation (application-level)
2. MongoDB JSON Schema validation (database-level via `bypassDocumentValidation: true`)

Example:
```typescript
// Bypass both validation layers (server-only)
await Users.insertAsync(
  { email: 'not-an-email' },
  { bypassSchema: true }
);
```

### Error handling

If validator attachment fails (e.g., existing collection has invalid data or schema can't be converted to MongoDB JSON Schema), the error surfaces as a rejection from the **first CRUD operation**, not from the constructor — attachment is asynchronous and a constructor cannot await it. The rejection repeats on every subsequent operation, since all write methods await the same stored promise. Fix data or schema issues before enabling database-level validation.

## Testing

### Test Framework and Setup

The package uses **Mocha** with **Chai** assertions for testing, integrated via Meteor's test framework with **Playwright** for browser-based client tests:

```bash
# First time setup: Install Playwright browsers
npm run test:install-browsers
# Or manually: npx playwright install

# If you encounter issues, you may need system dependencies:
# sudo npx playwright install-deps

# Run all tests (server + client)
meteor npm test

# Or directly with Meteor
TEST_BROWSER_DRIVER=playwright meteor test-packages ./ --once --driver-package meteortesting:mocha
```

**Note:** Playwright requires Chromium to be downloaded (~100MB). The first `npm run test:install-browsers` or `npx playwright install` will download the browser binaries to `~/.cache/ms-playwright/`. On some Linux systems, you may need to install additional system dependencies with `sudo npx playwright install-deps`.

### Test Structure

```
tests/
├── server.ts                     # Server test entry point
├── client.ts                     # Client test entry point
├── lib/
│   ├── AssertTypesEqual.ts      # TypeScript type equality assertion utility
│   ├── assertRejectsWithZodError.ts # Rejection assertion (zod 4 ZodError doesn't extend Error)
│   ├── clientTestModels.ts      # Shared models defined on both client and server
│   └── resetDatabase.ts         # Database cleanup helper for test isolation
├── unit/                         # Server-side tests
│   ├── Model.test.ts            # Core Model CRUD and validation tests
│   ├── generateJsonSchema.test.ts # JSON schema generation tests
│   ├── validateSchema.test.ts    # Schema validation policy tests
│   ├── AllowDeny.test.ts        # Allow/deny rule integration tests
│   ├── DenyUntrusted.test.ts    # Protected field tests
│   ├── DatabaseValidation.test.ts # attachValidator / MongoDB JSON Schema tests
│   ├── ExistingCollection.test.ts # Wrapping Meteor.users / issue #1 regression
│   ├── RegressionFixes.test.ts  # Per-release regression suites (2.1.0, 2.2.0)
│   └── ClientWritePath.test.ts  # The real client-mutation entry points (2.3.0 security suite)
└── client/                       # Client-side tests
    ├── basic.test.ts            # Basic package loading and functionality tests
    └── DenyUntrusted.test.ts    # Client-side protected field enforcement
```

**Entry points must use static imports.** `package.js` registers a separate
`api.mainModule` per architecture. Suites are pulled in with static `import`
statements rather than dynamic `import()`, because on the client a dynamic
import is fetched over DDP and does not resolve until after the test driver has
already run — which silently yields zero registered tests.

### Test Coverage

The package includes **187 tests**: 153 server-side and 34 client-side, all passing.

**Client writes must be tested through Meteor's own entry points.** Deny rules
only run for client-initiated (DDP) operations, so a server-side call to a Model
method — or to `collection.updateAsync()` — never reaches them. A test that
means to exercise client enforcement has to go through
`collection._validatedInsertAsync(userId, doc, null)` /
`collection._validatedUpdateAsync(userId, selector, modifier, {})`, which is
what Meteor calls when a browser's `/collection/insert` or `/collection/update`
message arrives (allow rules included: a restricted collection with no allow
rule refuses the write before any deny rule runs, so the fixture must register
one). Both 2.3.0 vulnerabilities survived because nothing in the suite did this
— `tests/unit/ClientWritePath.test.ts` is the harness for it, and
`tests/client/DenyUntrusted.test.ts` covers the same ground over a real DDP
round trip.

#### Server-Side Tests (153 tests)

**Model.test.ts** (`tests/unit/Model.test.ts`) - 17 tests
- `bypassSchema` option testing for insert and update operations
- Custom type behavior (`stringId`, `createdTimestamp`, `updatedTimestamp`)
- Schema relaxation for update operations (`relaxSchema`)
- MongoDB operation parsing (`parseMongoOperationAsync`)
- Modifier parsing with default values (`parseMongoModifierAsync`)
- TypeScript type inference validation using `AssertTypesEqual`

**generateJsonSchema.test.ts** (`tests/unit/generateJsonSchema.test.ts`) - 25 tests
- Basic Zod types (string, number, boolean, Date, null)
- String validations (min, max, length, regex, email, UUID, URL)
- Number validations (gt, lt, gte, lte, int, multipleOf)
- Enums (Zod enums, native TypeScript enums, literal unions)
- Arrays and array of unions
- Objects (strict, catchall, passthrough, optional fields)
- Complex types (unions, discriminated unions, intersections)
- Records (dynamic key-value pairs)
- Default values
- Error handling for unsupported types

**validateSchema.test.ts** (`tests/unit/validateSchema.test.ts`) - 3 tests
- Enforcement of non-empty string policy
- `nonEmptyString` helper validation
- `allowedEmptyString` explicit opt-in

#### Client-Side Tests (34 tests)

**basic.test.ts** (`tests/client/basic.test.ts`) - 4 tests
- Package loading and exports verification
- Model class availability on client
- CustomTypes and SchemaHelpers availability
- Basic Model instantiation

### Test Utilities

**createTestModel Factory Pattern**
```typescript
async function createTestModel<T extends MongoRecordZodType>(
  schema: T,
): Promise<Model<T, typeof stringId>> {
  const collectionName = `test_schema_${Random.id()}`;
  const model = new Model({ name: collectionName, schema });
  testModels.add(model);
  return model;
}
```
- Creates isolated test collections with unique random names
- Tracks models in a Set for automatic cleanup
- Used in `afterAll` hooks to drop collections

**Async Assertion Pattern with Chai-as-Promised**
```typescript
await assert.isFulfilled(model.insertAsync({ valid: "data" }));
await assert.isRejected(model.insertAsync({}), z.ZodError);
await assert.isRejected(
  collection.insertAsync({}),
  /Document failed validation/
);
```

**Type Safety Assertions**
```typescript
const typeTest: AssertTypesEqual<Expected, Actual> = true;
assert.isTrue(typeTest);
```
- Compile-time verification of TypeScript type inference
- Used extensively in Model.test.ts type declaration tests

**Mock Clock for Timestamp Testing**
```typescript
const initialDate = new Date();
setClock(() => initialDate);
// ... perform operations ...
resetClock(); // in afterEach
```

### Test Patterns

**Isolated Collections**: Each test creates unique collections with `Random.id()` to prevent test interference.

**Automatic Cleanup**: `afterAll` hooks drop test collections and clear tracking Sets.

**Real MongoDB**: Tests run against actual MongoDB (not mocks) in a Meteor environment.

**Nested Describe Blocks**: Organized by feature area (e.g., "customTypes" > "stringId").

**Shared Setup**: `beforeAll` hooks create test fixtures shared across related tests.

### Running Specific Tests

Mocha supports filtering tests by name using `--grep`:

```bash
TEST_BROWSER_DRIVER=playwright meteor test-packages ./ --once --driver-package meteortesting:mocha --grep "customTypes"
```

### Adding New Tests

When adding new tests:
1. Import utilities from `tests/lib/` as needed
2. Use `createTestModel` for Model tests or `createTestCollection` for schema tests
3. Add cleanup in `afterAll` hooks
4. Use `chai-as-promised` for async assertions
5. Follow existing test patterns for consistency
6. Add TypeScript type tests where appropriate using `AssertTypesEqual`

### Troubleshooting Tests

**Playwright browser not found:**
```bash
npx playwright install
```

**System dependencies missing (Linux):**
```bash
sudo npx playwright install-deps
```

**Port 3000 already in use:**
```bash
# Kill existing Meteor processes
pkill -f meteor
# Or use a different port
meteor test-packages ./ --port 3001 --once --driver-package meteortesting:mocha
```

**Client tests fail with "Cannot find module":**
- Ensure `Npm.depends()` in `package.js` matches the version in `package.json`
- Run `meteor reset` to clear cached builds
- Verify the dependency is installed in `node_modules/`
