import { Meteor } from "meteor/meteor";
import { Random } from "meteor/random";
import { assert } from "chai";
import { z } from "zod";
import { Model, schemaKnowsPath } from "../../src/model";
import { CustomTypes, SchemaHelpers } from "../../exports";
import type { MongoRecordZodType } from "../../src/generateJsonSchema";

const {
  denyUntrusted,
  nonEmptyString,
  resetClock,
  setClock,
  stringId,
} = CustomTypes;
const { withTimestamps } = SchemaHelpers;

/**
 * The real client-mutation entry points.
 *
 * `Model.updateAsync()` called on the server is trusted code: Meteor's deny
 * rules do not run for it, which is why every test that came before this file
 * could only assert on which fields the *schema* protects, never on what a
 * browser is actually allowed to write. `_validatedUpdateAsync` /
 * `_validatedInsertAsync` are what Meteor itself calls when a DDP
 * `/collection/update` or `/collection/insert` message arrives, so a write
 * pushed through them is a write from a browser -- deny rules, allow rules and
 * all.
 *
 * Two vulnerabilities lived behind that gap up to 2.2.0 (see the 2.3.0
 * CHANGELOG): a client-forgeable trust marker that turned off denyUntrusted
 * entirely, and an update-side "validation" that validated nothing.
 */
async function clientUpdate(
  model: Model<any, any>,
  id: string,
  modifier: Record<string, any>,
): Promise<number> {
  return (model.collection as any)._validatedUpdateAsync(
    "test-user",
    { _id: id },
    modifier,
    {},
  );
}

async function clientInsert(
  model: Model<any, any>,
  doc: Record<string, any>,
): Promise<string> {
  return (model.collection as any)._validatedInsertAsync(
    "test-user",
    { _id: Random.id(), ...doc },
    null,
  );
}

interface DeniedWrite {
  error: string;
  reason: string;
  details: string;
}

async function assertDenied(
  write: Promise<unknown>,
  expectedError: string,
): Promise<DeniedWrite> {
  let denial: any;
  try {
    await write;
  } catch (e) {
    denial = e;
  }
  assert.isOk(denial, "the write should have been denied, but it succeeded");
  assert.equal(
    denial.error,
    expectedError,
    `denied with the wrong error: ${denial.message}`,
  );
  return {
    error: String(denial.error),
    reason: String(denial.reason ?? ""),
    details: String(denial.details ?? ""),
  };
}

const testModels: Set<Model<any, any>> = new Set();

function createTestModel<T extends MongoRecordZodType>(
  schema: T,
): Model<T, typeof stringId> {
  const model = new Model({
    name: `test_client_write_${Random.id()}`,
    schema,
  });
  // A restricted collection with no allow rule refuses every client write
  // before any deny rule is consulted, so the tests would pass for the wrong
  // reason without this.
  model.allow({
    insert: () => true,
    update: () => true,
    remove: () => true,
  });
  testModels.add(model);
  return model;
}

// Everything an app protects, in one schema: a boolean flag with a default, an
// enum with a default, an optional field with none, a foreign key a client
// would love to point at somebody else, a protected counter, a protected array,
// and a nested protected field. Plus the auto-managed timestamps, which are
// protected by withTimestamps and are the reason trusted client writes needed
// to be able to carry protected fields at all.
const ProfileSchema = withTimestamps(
  z.object({
    ownerId: nonEmptyString,
    displayName: z.string().min(1).max(40),
    bio: z.string().min(1).max(4000).optional(),
    webLinks: z
      .array(z.object({ label: nonEmptyString, url: nonEmptyString }))
      .optional(),
    visits: z.number().default(0),
    isAdmin: denyUntrusted(z.boolean().default(false)),
    role: denyUntrusted(z.enum(["user", "admin"]).default("user")),
    apiKey: denyUntrusted(nonEmptyString.optional()),
    userId: denyUntrusted(nonEmptyString.optional()),
    credits: denyUntrusted(z.number().default(0)),
    badges: denyUntrusted(z.array(nonEmptyString).default([])),
    location: z
      .object({
        city: nonEmptyString.optional(),
        internalScore: denyUntrusted(z.number().default(0)),
      })
      .optional(),
  }),
);

describe("2.3.0 security fixes: client write path", function () {
  this.timeout(20000);

  let Profiles: Model<typeof ProfileSchema, typeof stringId>;

  this.beforeAll(function () {
    if (Meteor.isClient) return;
    Profiles = createTestModel(ProfileSchema);
  });

  this.afterEach(function () {
    resetClock();
  });

  this.afterAll(async function () {
    if (Meteor.isClient) return;
    for (const model of testModels) {
      try {
        await model.collection.dropCollectionAsync();
      } catch (e) {
        // Ignore errors (collection might not exist)
      }
    }
    testModels.clear();
    resetClock();
  });

  async function seedProfile(
    overrides: Record<string, any> = {},
  ): Promise<string> {
    // Server-side write: trusted, so it can set protected fields
    return Profiles.insertAsync({
      ownerId: "owner-1",
      displayName: "Original",
      ...overrides,
    } as any);
  }

  describe("the trust marker is not a trust marker", function () {
    it("denies a client update that stamps the marker onto protected fields", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();

      // Up to 2.2.0 this was ALLOWED and stored: the protected-field deny rule
      // short-circuited on a marker that travelled inside the client's own
      // modifier.
      const denial = await assertDenied(
        clientUpdate(Profiles, id, {
          $set: {
            displayName: "admin",
            isAdmin: true,
            role: "admin",
            userId: "somebody-elses-id",
            _meteortypedmodelTrusted: true,
          },
        }),
        "untrusted-field-modification",
      );
      assert.match(denial.reason, /isAdmin|role|userId/);

      const stored = await Profiles.collection.findOneAsync(id);
      assert.isOk(stored);
      assert.equal(stored.displayName, "Original");
      assert.equal(stored.isAdmin, false);
      assert.equal(stored.role, "user");
      assert.isUndefined(stored.userId);
    });

    it("denies a client insert that stamps the marker onto protected fields", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      await assertDenied(
        clientInsert(Profiles, {
          ownerId: "owner-1",
          displayName: "Hacker",
          isAdmin: true,
          _meteortypedmodelTrusted: true,
        }),
        "untrusted-field-modification",
      );

      assert.equal(
        await Profiles.collection.find({ displayName: "Hacker" }).countAsync(),
        0,
      );
    });

    it("gets nowhere with the marker on $setOnInsert either", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();
      // The second place the marker was honoured. Meteor refuses $setOnInsert
      // from a client before any deny rule is consulted (it isn't in
      // ALLOWED_UPDATE_OPERATIONS), so this asserts the outcome rather than
      // which layer produced it.
      let failed = false;
      try {
        await clientUpdate(Profiles, id, {
          $setOnInsert: { isAdmin: true, _meteortypedmodelTrusted: true },
        });
      } catch (e) {
        failed = true;
      }
      assert.isTrue(failed, "a client $setOnInsert should not be accepted");

      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.isAdmin, false);
    });

    it("never stores the marker, even on a write it allows", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();

      assert.equal(
        await clientUpdate(Profiles, id, {
          $set: { displayName: "Renamed", _meteortypedmodelTrusted: true },
        }),
        1,
      );
      const updated = await Profiles.collection.findOneAsync(id);
      assert.equal(updated?.displayName, "Renamed");
      assert.notProperty(updated, "_meteortypedmodelTrusted");

      const insertedId = await clientInsert(Profiles, {
        ownerId: "owner-1",
        displayName: "Marked",
        _meteortypedmodelTrusted: true,
      });
      const inserted = await Profiles.collection.findOneAsync(insertedId);
      assert.isOk(inserted);
      assert.notProperty(inserted, "_meteortypedmodelTrusted");
    });

    it("denies protected fields through every operator", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile({ apiKey: "secret" });

      const probes: Record<string, any>[] = [
        { $inc: { credits: 1000, _meteortypedmodelTrusted: true } },
        { $set: { credits: 1000 }, $unset: { apiKey: "" } },
        { $unset: { apiKey: "" } },
        { $push: { badges: "early-adopter" } },
        { $addToSet: { badges: "early-adopter" } },
        { $set: { "location.internalScore": 99 } },
        // the object *containing* a protected field
        { $set: { location: { city: "Denver", internalScore: 99 } } },
        { $set: { updatedAt: new Date("2000-01-01") } },
        { $set: { createdAt: new Date("2000-01-01") } },
      ];

      for (const modifier of probes) {
        await assertDenied(
          clientUpdate(Profiles, id, modifier),
          "untrusted-field-modification",
        );
      }

      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.credits, 0);
      assert.equal(stored?.apiKey, "secret");
      assert.deepEqual(stored?.badges, []);
    });
  });

  describe("the server computes what the client may not send", function () {
    it("stamps its own updatedAt on a client update", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const inserted = new Date("2024-01-01T00:00:00.000Z");
      setClock(() => inserted);
      const id = await seedProfile();

      // The client sends no updatedAt at all (Model.updateAsync strips it), and
      // could not be believed about it if it did
      const updated = new Date("2024-06-01T00:00:00.000Z");
      setClock(() => updated);
      assert.equal(
        await clientUpdate(Profiles, id, { $set: { displayName: "Renamed" } }),
        1,
      );

      const stored = await Profiles.collection.findOneAsync(id);
      assert.isOk(stored);
      assert.equal(stored.displayName, "Renamed");
      assert.equal(
        (stored.updatedAt as Date).toISOString(),
        updated.toISOString(),
        "updatedAt should be the server's clock, not the client's",
      );
      assert.equal(
        (stored.createdAt as Date).toISOString(),
        inserted.toISOString(),
        "createdAt is an insert-time value and must not move on update",
      );
    });

    it("materializes protected defaults on a client insert", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const now = new Date("2024-03-03T03:03:03.000Z");
      setClock(() => now);

      const id = await clientInsert(Profiles, {
        ownerId: "owner-1",
        displayName: "Newcomer",
      });

      const stored = await Profiles.collection.findOneAsync(id);
      assert.isOk(stored);
      assert.equal(stored.isAdmin, false);
      assert.equal(stored.role, "user");
      assert.equal(stored.credits, 0);
      assert.deepEqual(stored.badges, []);
      assert.equal((stored.createdAt as Date).toISOString(), now.toISOString());
      assert.equal((stored.updatedAt as Date).toISOString(), now.toISOString());
    });

    it("leaves a protected field alone when the client writes its parent", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      // Guard for the materialization step: a $set of the containing object is
      // denied (previous suite), so the only way `location` gets written is by
      // the server. What must not happen is Mongo rejecting a modifier that
      // touches both a path and a descendant of it.
      const id = await seedProfile();
      assert.equal(
        await clientUpdate(Profiles, id, { $set: { "location.city": "Denver" } }),
        1,
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.location?.city, "Denver");
    });

    it("strips protected fields from a client-side write before it is sent", function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      // What Model.insertAsync/updateAsync do on the client, unit-tested here
      // because the stripping is what makes the deny rules able to refuse
      // protected fields unconditionally.
      const doc = {
        ownerId: "owner-1",
        displayName: "Newcomer",
        isAdmin: false,
        role: "user",
        createdAt: new Date(),
        updatedAt: new Date(),
        location: { city: "Denver", internalScore: 0 },
      };
      const stripped = (Profiles as any).withoutProtectedFields(doc);
      assert.deepEqual(Object.keys(stripped).sort(), [
        "displayName",
        "location",
        "ownerId",
      ]);
      assert.deepEqual(stripped.location, { city: "Denver" });
      // the caller's object is left alone
      assert.property(doc, "isAdmin");
      assert.property(doc.location, "internalScore");

      const modifier = {
        $set: { displayName: "Renamed", updatedAt: new Date() },
        $inc: { visits: 1 },
      };
      const strippedModifier = (Profiles as any).withoutProtectedFieldsInModifier(
        modifier,
      );
      assert.deepEqual(strippedModifier, {
        $set: { displayName: "Renamed" },
        $inc: { visits: 1 },
      });

      // An operand emptied by stripping is dropped: Mongo rejects `$set: {}`
      const onlyManaged = (Profiles as any).withoutProtectedFieldsInModifier({
        $set: { updatedAt: new Date() },
        $inc: { visits: 1 },
      });
      assert.deepEqual(onlyManaged, { $inc: { visits: 1 } });
    });
  });

  describe("client modifiers are actually validated", function () {
    it("enforces string length", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();
      // Up to 2.2.0: stored. The modifier was parsed against the relaxed
      // *document* schema, whose top-level keys are field names -- so `$set`
      // was an unknown key on a loose object and no field was ever exercised.
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { bio: "x".repeat(9000) } }),
        "validation-error",
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.isUndefined(stored?.bio);
    });

    it("enforces types", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { displayName: 12345 } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { webLinks: "not-an-array" } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { visits: "lots" } }),
        "validation-error",
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.displayName, "Original");
      assert.equal(stored?.visits, 0);
    });

    it("rejects off-schema fields", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { injected: "surprise" } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { "location.injected": true } }),
        "validation-error",
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.notProperty(stored, "injected");
    });

    it("still allows a legitimate partial update", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile({ bio: "hello", visits: 3 });
      assert.equal(
        await clientUpdate(Profiles, id, { $set: { displayName: "Renamed" } }),
        1,
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.displayName, "Renamed");
      assert.equal(stored?.bio, "hello", "an absent field must be left alone");
      assert.equal(stored?.visits, 3);
    });

    it("still allows dotted paths, arrays and operators", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();

      assert.equal(
        await clientUpdate(Profiles, id, {
          $set: {
            "location.city": "Denver",
            webLinks: [{ label: "site", url: "https://example.com" }],
          },
        }),
        1,
      );
      assert.equal(await clientUpdate(Profiles, id, { $inc: { visits: 2 } }), 1);
      assert.equal(
        await clientUpdate(Profiles, id, {
          $push: { webLinks: { label: "blog", url: "https://blog.example" } },
        }),
        1,
      );

      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.location?.city, "Denver");
      assert.equal(stored?.visits, 2);
      assert.equal(stored?.webLinks?.length, 2);
    });

    it("validates dotted paths and operator operands", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile();
      await assertDenied(
        clientUpdate(Profiles, id, { $set: { "location.city": 42 } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $inc: { visits: "one" } }),
        "validation-error",
      );
      await assertDenied(
        // A pushed element is parsed against the (relaxed) element schema, so
        // its own field types still hold. Whether every *required* key of the
        // element is present is not checked -- relaxSchema deliberately relaxes
        // array elements so that `$set: {"webLinks.0.label": …}` and `$each`
        // parse at all.
        clientUpdate(Profiles, id, {
          $push: { webLinks: { label: 42, url: "https://example.com" } },
        }),
        "validation-error",
      );
      const stored = await Profiles.collection.findOneAsync(id);
      assert.isUndefined(stored?.location);
      assert.equal(stored?.visits, 0);
    });

    it("refuses to unset a field the schema fills in", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const id = await seedProfile({ bio: "hello" });

      // optional: fine
      assert.equal(await clientUpdate(Profiles, id, { $unset: { bio: "" } }), 1);

      // required, defaulted, and unknown: not fine
      await assertDenied(
        clientUpdate(Profiles, id, { $unset: { displayName: "" } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $unset: { visits: "" } }),
        "validation-error",
      );
      await assertDenied(
        clientUpdate(Profiles, id, { $unset: { nosuchfield: "" } }),
        "validation-error",
      );

      const stored = await Profiles.collection.findOneAsync(id);
      assert.isUndefined(stored?.bio);
      assert.equal(stored?.displayName, "Original");
      assert.equal(stored?.visits, 0);
    });

    it("validates client inserts, including off-schema fields", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      await assertDenied(
        clientInsert(Profiles, { ownerId: "owner-1", displayName: 12345 }),
        "validation-error",
      );
      await assertDenied(
        clientInsert(Profiles, { ownerId: "owner-1" }),
        "validation-error",
      );
      await assertDenied(
        clientInsert(Profiles, {
          ownerId: "owner-1",
          displayName: "Newcomer",
          injected: "surprise",
        }),
        "validation-error",
      );
      await assertDenied(
        clientInsert(Profiles, {
          ownerId: "owner-1",
          displayName: "Newcomer",
          location: { city: "Denver", injected: true },
        }),
        "validation-error",
      );

      // and still accepts a legitimate one
      const id = await clientInsert(Profiles, {
        ownerId: "owner-1",
        displayName: "Newcomer",
        location: { city: "Denver" },
      });
      const stored = await Profiles.collection.findOneAsync(id);
      assert.equal(stored?.displayName, "Newcomer");
      assert.equal(stored?.location?.city, "Denver");
    });

    it("leaves a stored prefault subdocument alone (2.2.0 regression, client path)", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }
      const model = createTestModel(
        z.object({
          title: nonEmptyString,
          settings: z
            .object({
              theme: nonEmptyString.default("light"),
              notify: z.boolean().default(true),
            })
            .prefault({}),
        }),
      );

      const id = await model.insertAsync({ title: "one" });
      await model.updateAsync(id, { $set: { "settings.theme": "dark" } });

      assert.equal(
        await clientUpdate(model, id, { $set: { title: "two" } }),
        1,
      );

      const stored = await model.collection.findOneAsync(id);
      assert.equal(stored?.title, "two");
      assert.equal(
        stored?.settings?.theme,
        "dark",
        "an unrelated client update must not re-materialize the prefault",
      );
    });
  });

  describe("schemaKnowsPath", function () {
    it("resolves through objects, arrays, records and unions", function () {
      const schema = z.object({
        name: nonEmptyString,
        tags: z.array(nonEmptyString),
        rows: z.array(z.object({ label: nonEmptyString })),
        meta: z.object({ nested: z.object({ deep: z.number() }) }),
        anything: z.record(z.string(), z.number()),
        loose: z.looseObject({ known: z.number() }),
        either: z.union([
          z.object({ kind: z.literal("a"), a: z.number() }),
          z.object({ kind: z.literal("b"), b: z.number() }),
        ]),
      });

      assert.isTrue(schemaKnowsPath(schema, "name"));
      assert.isTrue(schemaKnowsPath(schema, "meta.nested.deep"));
      assert.isTrue(schemaKnowsPath(schema, "tags.0"));
      assert.isTrue(schemaKnowsPath(schema, "rows.$.label"));
      assert.isTrue(schemaKnowsPath(schema, "anything.whatever"));
      assert.isTrue(schemaKnowsPath(schema, "loose.unlisted"));
      assert.isTrue(schemaKnowsPath(schema, "either.a"));
      assert.isTrue(schemaKnowsPath(schema, "either.b"));

      assert.isFalse(schemaKnowsPath(schema, "nope"));
      assert.isFalse(schemaKnowsPath(schema, "meta.nested.nope"));
      assert.isFalse(schemaKnowsPath(schema, "tags.nope"));
      assert.isFalse(schemaKnowsPath(schema, "rows.0.nope"));
      assert.isFalse(schemaKnowsPath(schema, "either.c"));
    });
  });
});
