import { Meteor } from "meteor/meteor";
import { Random } from "meteor/random";
import { assert } from "chai";
import { z } from "zod";
import { Model } from "../../src/model";
import { CustomTypes, SchemaHelpers } from "../../exports";
import type { AssertTypesEqual } from "../lib/AssertTypesEqual";

const { nonEmptyString } = CustomTypes;
const { withCommon } = SchemaHelpers;

const testModels: Set<Model<any, any>> = new Set();

/**
 * Regression suite for the 2.1.0 fixes:
 *  1. optional fields typed `never` under the default (all-fields) projection
 *  2. operator-queried selector fields typed `never` in result types
 *  3. allow/deny rules may be async (Meteor 3 awaits them)
 *  4. withCommon + attachValidator rejected system-context writes
 *     (createdBy was required in the generated $jsonSchema)
 *  5. addIndex only recorded specs and never created indexes
 */
describe("2.1.0 regression fixes", function () {
  this.timeout(10000);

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
  });

  describe("optional fields under the default projection", function () {
    const OptionalFieldSchema = z.object({
      name: nonEmptyString,
      note: nonEmptyString.optional(),
    });

    it("types optional fields as T[K], not never, and round-trips them", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_optional_projection_${Random.id()}`,
        schema: OptionalFieldSchema,
      });
      testModels.add(model);

      const id = await model.insertAsync({ name: "with-note", note: "hello" });
      const doc = await model.findOneAsync(id);
      assert.ok(doc);

      // Previously `never`: AllFieldsOf's homomorphic mapping kept the
      // optional modifier, so the projection entry was `1 | undefined`.
      type NoteType = NonNullable<typeof doc>["note"];
      const noteTypeTest: AssertTypesEqual<NoteType, string | undefined> = true;
      assert.isTrue(noteTypeTest);

      assert.strictEqual(doc.note, "hello");
    });
  });

  describe("operator selectors in result types", function () {
    const CountedSchema = z.object({
      label: nonEmptyString,
      count: z.number(),
    });

    it("keeps the field's type when queried with an operator", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_operator_selector_${Random.id()}`,
        schema: CountedSchema,
      });
      testModels.add(model);

      await model.insertAsync({ label: "low", count: 1 });
      await model.insertAsync({ label: "high", count: 10 });

      const docs = await model.find({ count: { $lte: 5 } }).fetchAsync();

      // Previously `never`: {$lte: 5} does not extend number, and the
      // narrowing type collapsed instead of falling back to the field type.
      type CountType = (typeof docs)[number]["count"];
      const countTypeTest: AssertTypesEqual<CountType, number> = true;
      assert.isTrue(countTypeTest);

      assert.strictEqual(docs.length, 1);
      assert.strictEqual(docs[0]!.count + 1, 2);

      // Literal narrowing still works (as const keeps the literal type
      // through generic inference).
      const exact = await model.findOneAsync({ label: "high" } as const);
      type LabelType = NonNullable<typeof exact>["label"];
      const labelTypeTest: AssertTypesEqual<LabelType, "high"> = true;
      assert.isTrue(labelTypeTest);
    });
  });

  describe("async allow/deny rules", function () {
    it("accepts promise-returning rules at the type level and registers them", function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_async_rules_${Random.id()}`,
        schema: z.object({ owner: nonEmptyString }),
      });
      testModels.add(model);

      // Compile-time: these rule signatures previously required sync
      // booleans even though Meteor 3's allow-deny awaits promises.
      model.allow({
        insert: async (userId, doc) => userId !== null && doc.owner === userId,
        update: async (userId) => Promise.resolve(userId !== null),
        remove: (userId) => userId !== null,
      });
      model.deny({
        update: async (_userId, _doc, fieldNames) =>
          fieldNames.includes("owner"),
      });

      assert.ok(model);
    });
  });

  describe("withCommon + attachValidator system-context writes", function () {
    it("accepts an insert with no ambient user (seeds, cron, tests)", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const SeededSchema = withCommon(z.object({ title: nonEmptyString }));
      const model = new Model({
        name: `test_system_write_${Random.id()}`,
        schema: SeededSchema,
        attachValidator: true,
      });
      testModels.add(model);

      // Previously: DocumentValidationFailure — createdBy was required by
      // the generated $jsonSchema but resolves undefined with no user.
      const id = await model.insertAsync({ title: "seeded at startup" });
      const doc = await model.findOneAsync(id);
      assert.ok(doc);
      assert.instanceOf(doc.createdAt, Date);
      assert.isUndefined(doc.createdBy);

      // Honest type: createdBy can be undefined for system writes.
      type CreatedByType = NonNullable<typeof doc>["createdBy"];
      const createdByTypeTest: AssertTypesEqual<
        CreatedByType,
        string | undefined
      > = true;
      assert.isTrue(createdByTypeTest);

      // And updates still work on the system-created document.
      await model.updateAsync(id, { $set: { title: "edited later" } });
      const updated = await model.findOneAsync(id);
      assert.strictEqual(updated?.title, "edited later");
    });
  });

  describe("addIndex creates indexes", function () {
    it("enforces a unique index before the first write", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_creation_${Random.id()}`,
        schema: z.object({ email: nonEmptyString }),
      });
      testModels.add(model);
      model.addIndex({ email: 1 }, { unique: true });

      await model.insertAsync({ email: "unique@example.test" });
      // Previously: addIndex only recorded the spec, nothing was created,
      // and the duplicate insert succeeded.
      await assert.isRejected(
        model.insertAsync({ email: "unique@example.test" }),
        /duplicate key|E11000/,
      );

      const indexes = await model.collection.rawCollection().indexes();
      assert.ok(
        indexes.some((index: any) => index.key.email === 1 && index.unique),
        "unique index on email should exist",
      );
    });
  });
});

/**
 * Regression suite for the 2.2.0 fixes:
 *  1. `relaxSchema` had no case for zod 4's `prefault`, so every unrelated
 *     update re-materialized the prefault value into $set (data loss)
 *  2. `relaxSchema` did not recurse through wrapper types, so a dotted $set
 *     into a wrapped subdocument failed validation (and `catch` had the same
 *     data-loss shape as `prefault`)
 *  3. a conflicting `addIndex` re-raised Mongo's error on every subsequent
 *     write instead of surfacing once with an actionable remedy
 */
describe("2.2.0 regression fixes", function () {
  this.timeout(20000);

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
  });

  describe("prefault subdocuments (issue #2)", function () {
    const opensAt = new Date("2026-01-01T00:00:00.000Z");
    const closesAt = new Date("2026-02-01T00:00:00.000Z");

    const EventSchema = z.object({
      title: nonEmptyString,
      published: z.boolean().default(false),
      cfp: z
        .object({
          opensAt: z.date().optional(),
          closesAt: z.date().optional(),
          paused: z.boolean().default(false),
          window: z
            .object({
              start: z.date().optional(),
              end: z.date().optional(),
            })
            .optional(),
        })
        .prefault({}),
    });

    it("leaves a stored prefault subdocument untouched on an unrelated update", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_prefault_${Random.id()}`,
        schema: EventSchema,
      });
      testModels.add(model);

      const id = await model.insertAsync({ title: "Conf" });
      await model.updateAsync(id, {
        $set: { cfp: { opensAt, closesAt, paused: false } },
      });

      const configured = await model.findOneAsync(id);
      assert.deepEqual(configured?.cfp.opensAt, opensAt);

      // Previously: the relaxed schema was the live prefault schema, so this
      // unrelated update materialized `{}` -> `{paused: false}` into $set and
      // wiped the configured window.
      await model.updateAsync(id, { $set: { published: true } });

      const after = await model.findOneAsync(id);
      assert.isTrue(after?.published);
      assert.deepEqual(after?.cfp.opensAt, opensAt);
      assert.deepEqual(after?.cfp.closesAt, closesAt);
    });

    it("still materializes the prefault on insert and upsert-insert", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_prefault_insert_${Random.id()}`,
        schema: EventSchema,
      });
      testModels.add(model);

      const id = await model.insertAsync({ title: "Inserted" });
      const inserted = await model.findOneAsync(id);
      // prefault values are fed *through* the inner schema, so the nested
      // default materializes too
      assert.deepEqual(inserted?.cfp, { paused: false });

      const { insertedId } = await model.upsertAsync(
        { title: "Upserted" },
        { $set: { title: "Upserted" } },
      );
      assert.ok(insertedId);
      const upserted = await model.findOneAsync(insertedId!);
      assert.deepEqual(upserted?.cfp, { paused: false });
    });

  });
});
