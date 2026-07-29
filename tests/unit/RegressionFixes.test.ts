import { Meteor } from "meteor/meteor";
import { Random } from "meteor/random";
import { assert } from "chai";
import { z } from "zod";
import { Model, isIndexConflictError, relaxSchema } from "../../src/model";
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

    it("accepts a dotted $set through a prefault subdocument", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_prefault_dotted_${Random.id()}`,
        schema: EventSchema,
      });
      testModels.add(model);

      const id = await model.insertAsync({ title: "Dotted" });
      await model.updateAsync(id, { $set: { "cfp.paused": true } });
      // Two levels deep: previously threw "Unable to traverse schema type
      // pipe" because a relaxed prefault/default is a ZodPipe
      await model.updateAsync(id, { $set: { "cfp.window.start": opensAt } });

      const doc = await model.findOneAsync(id);
      assert.isTrue(doc?.cfp.paused);
      assert.deepEqual(doc?.cfp.window?.start, opensAt);
      assert.strictEqual(doc?.title, "Dotted");
    });
  });

  describe("relaxSchema recurses through wrapper types", function () {
    // One field per wrapper type the default branch used to swallow. Each
    // wraps the same two-key subdocument so a dotted $set into it produces a
    // partial document that a strict inner object would reject.
    const sub = () => z.object({ a: nonEmptyString, b: nonEmptyString });

    const WrappedSchema = z.object({
      name: nonEmptyString,
      opt: sub().optional(),
      nullableSub: sub().nullable(),
      nullishSub: sub().nullish(),
      readonlySub: sub().readonly(),
      requiredSub: sub().optional().nonoptional(),
      defaulted: sub().default({ a: "a", b: "b" }),
      lazySub: z.lazy(() => sub()),
      // A transform chain (ZodPipe) around a subdocument
      piped: sub().transform((v) => v),
      // z.preprocess() is a ZodPipe the other way round: the shape is on `out`
      prepped: z.preprocess((v) => v, sub()),
      // Value-producing transform: must NOT materialize on an unrelated update
      stamped: sub().transform((v) => ({ ...v, seen: true })),
      status: z.enum(["draft", "published"]).catch("draft"),
      deep: z.object({ inner: sub() }).optional(),
    });

    async function seed() {
      const model = new Model({
        name: `test_wrappers_${Random.id()}`,
        schema: WrappedSchema,
      });
      testModels.add(model);
      const id = await model.insertAsync({
        name: "wrapped",
        opt: { a: "a", b: "b" },
        nullableSub: { a: "a", b: "b" },
        nullishSub: { a: "a", b: "b" },
        readonlySub: { a: "a", b: "b" },
        requiredSub: { a: "a", b: "b" },
        lazySub: { a: "a", b: "b" },
        piped: { a: "a", b: "b" },
        prepped: { a: "a", b: "b" },
        stamped: { a: "a", b: "b" },
        status: "draft",
        deep: { inner: { a: "a", b: "b" } },
      });
      return { model, id };
    }

    it("accepts a dotted $set into each wrapped subdocument", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const { model, id } = await seed();

      // Every one of these previously rejected: the relaxed schema still held
      // the strict inner object, which requires both `a` and `b`.
      for (const field of [
        "opt",
        "nullableSub",
        "nullishSub",
        "readonlySub",
        "requiredSub",
        "defaulted",
        "lazySub",
        "piped",
        "prepped",
      ]) {
        await model.updateAsync(id, { $set: { [`${field}.a`]: "updated" } });
      }
      // Two levels deep, through an optional wrapper
      await model.updateAsync(id, { $set: { "deep.inner.a": "updated" } });

      const doc: any = await model.findOneAsync(id);
      for (const field of [
        "opt",
        "nullableSub",
        "nullishSub",
        "readonlySub",
        "requiredSub",
        "defaulted",
        "lazySub",
        "piped",
        "prepped",
      ]) {
        assert.strictEqual(doc[field].a, "updated", `${field}.a`);
        assert.strictEqual(doc[field].b, "b", `${field}.b preserved`);
      }
      assert.strictEqual(doc.deep.inner.a, "updated");
      assert.strictEqual(doc.deep.inner.b, "b");
    });

    it("leaves wrapped fields untouched on an unrelated update", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const { model, id } = await seed();
      await model.updateAsync(id, { $set: { status: "published" } });
      const before: any = await model.findOneAsync(id);

      await model.updateAsync(id, { $set: { name: "renamed" } });
      const after: any = await model.findOneAsync(id);

      assert.strictEqual(after.name, "renamed");
      // `catch` had exactly the prefault bug: an absent key tripped the catch,
      // which materialized "draft" into $set and reset the stored status.
      assert.strictEqual(after.status, "published");
      // A transform that builds a value out of undefined must not ride along
      // in $set either.
      assert.deepEqual(after.stamped, before.stamped);
      for (const field of [
        "opt",
        "nullableSub",
        "nullishSub",
        "readonlySub",
        "requiredSub",
        "defaulted",
        "lazySub",
        "piped",
        "prepped",
        "deep",
      ]) {
        assert.deepEqual(after[field], before[field], field);
      }
    });

    it("still applies catch and nullable semantics on writes", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const { model, id } = await seed();

      // catch still swallows an invalid *provided* value
      await model.updateAsync(id, { $set: { status: "nonsense" as any } });
      assert.strictEqual((await model.findOneAsync(id))?.status, "draft");

      // nullable still accepts null
      await model.updateAsync(id, { $set: { nullableSub: null } });
      assert.isNull((await model.findOneAsync(id))?.nullableSub);
    });
  });

  describe("upsert-inserts match inserts", function () {
    // The relaxed schema is what builds $setOnInsert, so anything it fails to
    // materialize is a field an upsert-created document silently lacks. zod's
    // handleOptionalResult drops a value carrying the `fallback` flag that
    // every transform sets, so a single stray .optional() in the relaxed chain
    // is enough to lose a default -- with no validation error anywhere,
    // because the schema still *accepts* the missing field.
    const sub = () =>
      z.object({ a: nonEmptyString.default("a"), b: nonEmptyString.optional() });

    const cases: [string, () => z.ZodType][] = [
      ["default", () => sub().default({ a: "a" })],
      ["optional(default)", () => sub().default({ a: "a" }).optional()],
      ["nullable(default)", () => sub().default({ a: "a" }).nullable()],
      ["readonly(default)", () => sub().default({ a: "a" }).readonly()],
      ["prefault", () => sub().prefault({})],
      ["optional(prefault)", () => sub().prefault({}).optional()],
      ["nullable(prefault)", () => sub().prefault({}).nullable()],
      ["catch(enum)", () => z.enum(["draft", "published"]).catch("draft")],
      ["catch(object)", () => sub().catch({ a: "caught" })],
      ["lazy(default)", () => z.lazy(() => nonEmptyString.default("lazy"))],
      ["scalar default", () => nonEmptyString.default("scalar")],
    ];

    it("materializes the same wrapped defaults insertAsync does", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      // Collected rather than asserted per case, so one run reports every
      // wrapper that lost its default instead of stopping at the first
      const mismatches: string[] = [];

      for (const [label, makeField] of cases) {
        // `any`: the field schema varies per case, so there is no single
        // static input type to write here
        const model: any = new Model({
          name: `test_upsert_parity_${Random.id()}`,
          schema: z.object({ key: nonEmptyString, field: makeField() }),
        });
        testModels.add(model);

        const insertedId = await model.insertAsync({ key: "inserted" });
        const inserted: any = await model.findOneAsync(insertedId);

        const { insertedId: upsertedId } = await model.upsertAsync(
          { key: "upserted" },
          { $set: { key: "upserted" } },
        );
        assert.ok(upsertedId, `${label}: upsert should have inserted`);
        const upserted: any = await model.findOneAsync(upsertedId!);

        if (
          JSON.stringify(upserted.field) !== JSON.stringify(inserted.field)
        ) {
          mismatches.push(
            `${label}: insert produced ${JSON.stringify(
              inserted.field,
            )}, upsert-insert produced ${JSON.stringify(upserted.field)}`,
          );
        }
      }

      assert.deepEqual(
        mismatches,
        [],
        "upsert-inserts must produce the same document as inserts",
      );
    });

    it("still leaves those fields alone on a plain update", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_upsert_parity_update_${Random.id()}`,
        schema: z.object({
          key: nonEmptyString,
          status: z.enum(["draft", "published"]).catch("draft"),
          settings: z
            .object({ theme: nonEmptyString.optional() })
            .prefault({}),
        }),
      });
      testModels.add(model);

      const id = await model.insertAsync({ key: "k", status: "published" });
      await model.updateAsync(id, { $set: { "settings.theme": "dark" } });
      await model.updateAsync(id, { $set: { key: "k2" } });

      const doc = await model.findOneAsync(id);
      assert.strictEqual(doc?.status, "published");
      assert.strictEqual(doc?.settings.theme, "dark");
    });
  });

  describe("relaxation robustness", function () {
    it("relaxes recursive schemas without blowing the stack", function () {
      // zod 4's recommended recursion idiom. Relaxing the wrapper types
      // recurses where it used to bottom out, so relaxation has to notice it
      // has re-entered the same schema.
      const Node: any = z.object({
        label: nonEmptyString,
        get child() {
          return Node.optional();
        },
      });

      const relaxed = relaxSchema(Node);
      const parsed = relaxed.safeParse({
        label: "root",
        child: { label: "child" },
      });
      assert.isTrue(parsed.success);

      // Same for the z.lazy() form
      const Lazy: any = z.lazy(() =>
        z.object({ label: nonEmptyString, child: Lazy.optional() }),
      );
      assert.isTrue(relaxSchema(Lazy).safeParse({ label: "root" }).success);
    });

    it("keeps running a transform that threw while being probed", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      // A transform that only works inside an operation, like one calling
      // Meteor.userId(). relaxSchema probes with undefined at construction
      // time, outside any operation, so the probe throws.
      let inOperation = false;
      let stamps = 0;
      const stamp = () => {
        if (!inOperation) throw new Error("no operation context");
        stamps += 1;
        return `stamp-${stamps}`;
      };

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: any[]) => {
        warnings.push(args.map((a) => String(a)).join(" "));
      };
      let model: any;
      try {
        model = new Model({
          name: `test_probe_throws_${Random.id()}`,
          schema: z.object({
            title: nonEmptyString,
            mark: nonEmptyString.optional().transform((v) => v ?? stamp()),
          }),
        });
      } finally {
        console.warn = originalWarn;
      }
      testModels.add(model);

      assert.isTrue(
        warnings.some((line) => line.includes("typed:model:")),
        "a probe that throws must be reported, not swallowed",
      );

      inOperation = true;
      const id = await model.insertAsync({ title: "first" });
      assert.strictEqual((await model.findOneAsync(id))?.mark, "stamp-1");

      // Previously: the throwing probe was classified as "rejects undefined",
      // the relaxed chain skipped the transform, and the field was never
      // populated again -- silently.
      await model.updateAsync(id, { $set: { title: "second" } });
      assert.strictEqual((await model.findOneAsync(id))?.mark, "stamp-2");
    });
  });

  describe("$setOnInsert de-confliction", function () {
    it("keeps keys that merely share a prefix with a $set path", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_setoninsert_prefix_${Random.id()}`,
        schema: z.object({
          slug: nonEmptyString,
          cfp: z.object({ paused: z.boolean().optional() }).optional(),
          cfpNotes: nonEmptyString.optional(),
        }),
      });
      testModels.add(model);

      // "cfpNotes" is a sibling of "cfp", not a descendant: the overlap rule
      // is segment-based, so it must survive
      const { insertedId } = await model.upsertAsync(
        { slug: "conf" },
        {
          $set: { slug: "conf", "cfp.paused": true },
          $setOnInsert: { cfpNotes: "kept" },
        },
      );
      assert.ok(insertedId);

      const doc = await model.findOneAsync(insertedId!);
      assert.strictEqual(doc?.cfpNotes, "kept");
      assert.isTrue(doc?.cfp?.paused);
    });
  });

  describe("index redefinition", function () {
    // Collect what the package logs, ignoring Meteor's own createIndexAsync
    // console.error of the raw driver error
    async function captureLogs<T>(fn: () => Promise<T>): Promise<{
      result: T;
      logs: string[];
    }> {
      const logs: string[] = [];
      const original = console.error;
      console.error = (...args: any[]) => {
        const line = args.map((a) => String(a)).join(" ");
        if (line.includes("typed:model:")) {
          logs.push(line);
        }
      };
      try {
        const result = await fn();
        return { result, logs };
      } finally {
        console.error = original;
      }
    }

    it("recognizes MongoDB's conflict errors, including through Meteor's wrapper", function () {
      // Meteor's Collection.createIndexAsync re-throws a Meteor.Error, which
      // drops code/codeName -- so on the normal path only the message is left
      // to go on, and a phrasing change would silently flip fail-closed to
      // fail-open. Pin both paths.
      assert.isTrue(isIndexConflictError({ code: 85 }));
      assert.isTrue(isIndexConflictError({ code: 86 }));
      assert.isTrue(
        isIndexConflictError({ codeName: "IndexKeySpecsConflict" }),
      );
      assert.isTrue(
        isIndexConflictError({ codeName: "IndexOptionsConflict" }),
      );
      assert.isTrue(
        isIndexConflictError({
          message:
            'An error occurred when creating an index for collection "events: ' +
            "An existing index has the same name as the requested index. When " +
            "index names are not specified, they are auto generated and can " +
            "cause conflicts. Please refer to our documentation. Requested " +
            "index: { key: { slug: 1 }, name: \"slug_1\", unique: true }, " +
            'existing index: { key: { slug: 1 }, name: "slug_1" }',
        }),
      );
      assert.isTrue(
        isIndexConflictError({
          message:
            "An equivalent index already exists with the same name but " +
            "different options.",
        }),
      );
      assert.isTrue(
        isIndexConflictError({
          message: "Index already exists with a different name: legacy_email",
        }),
      );

      assert.isFalse(isIndexConflictError(undefined));
      assert.isFalse(
        isIndexConflictError({ code: 11000, message: "E11000 duplicate key" }),
      );
    });

    it("swallows a conflict only when the existing index enforces the same constraints", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_equivalent_${Random.id()}`,
        schema: z.object({ email: nonEmptyString }),
      });
      testModels.add(model);

      // Same keys, same constraint, different name: cosmetic
      await model.collection
        .rawCollection()
        .createIndex({ email: 1 }, { unique: true, name: "legacy_email" });

      const { logs } = await captureLogs(async () => {
        model.addIndex({ email: 1 }, { unique: true });
        // Previously: every write on the collection re-raised Mongo's error,
        // so unrelated methods failed with a generic message
        await model.insertAsync({ email: "first@example.test" });
        return model.updateAsync(
          { email: "first@example.test" },
          { $set: { email: "renamed@example.test" } },
        );
      });

      assert.strictEqual(
        model.indexErrors.length,
        1,
        "the conflict should be recorded exactly once",
      );
      const message = model.indexErrors[0]!.message;
      assert.include(message, "email_1", "names the index that was declared");
      assert.include(message, model.name, "names the collection");
      assert.include(message, "enforces the same constraints");
      // The remedy must name the index that actually EXISTS -- this is the
      // "same keys under a different name" case, so dropIndex("email_1")
      // would fail with "index not found"
      assert.include(
        message,
        `db.${model.name}.dropIndex("legacy_email")`,
        "spells out a remedy that names the existing index",
      );

      assert.strictEqual(logs.length, 1, "logged once, not once per write");

      // ...and uniqueness is genuinely still enforced
      await assert.isRejected(
        model.insertAsync({ email: "renamed@example.test" }),
        /duplicate key|E11000/,
      );

      // The remedy is a copy-paste command, so run exactly what it printed
      const remedy = /dropIndex\("([^"]+)"\)/.exec(message);
      assert.ok(remedy, "message should contain a dropIndex() command");
      await assert.isFulfilled(
        model.collection.rawCollection().dropIndex(remedy![1]!),
        "the index named in the remedy should exist",
      );
    });

    it("fails closed when the existing index does not enforce a declared unique constraint", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_lost_unique_${Random.id()}`,
        schema: z.object({ email: nonEmptyString }),
      });
      testModels.add(model);

      // An earlier deploy created this index without `unique`
      await model.collection.rawCollection().createIndex({ email: 1 });

      await captureLogs(async () => {
        model.addIndex({ email: 1 }, { unique: true });
        // Continuing here would leave the uniqueness constraint silently
        // unenforced in production -- worse than a loud failure
        await assert.isRejected(
          model.insertAsync({ email: "first@example.test" }),
          /DIFFERENT constraints/,
        );
      });

      assert.strictEqual(model.indexErrors.length, 1);
      const message = model.indexErrors[0]!.message;
      assert.include(message, "is NOT in force");
      assert.include(message, `db.${model.name}.dropIndex("email_1")`);
    });

    it("fails closed when a declared partial filter is missing from the existing index", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_lost_partial_${Random.id()}`,
        schema: z.object({ email: nonEmptyString }),
      });
      testModels.add(model);

      await model.collection
        .rawCollection()
        .createIndex({ email: 1 }, { unique: true });

      await captureLogs(async () => {
        model.addIndex(
          { email: 1 },
          { unique: true, partialFilterExpression: { email: { $exists: true } } },
        );
        await assert.isRejected(
          model.insertAsync({ email: "first@example.test" }),
          /DIFFERENT constraints/,
        );
      });

      assert.strictEqual(model.indexErrors.length, 1);
    });

    it("honors an explicit index name", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_named_${Random.id()}`,
        schema: z.object({ slug: nonEmptyString }),
      });
      testModels.add(model);

      // Previously dropped by normalizeIndexOptions, so the auto-generated
      // name won and there was no way to name an index
      model.addIndex({ slug: 1 }, { name: "slug_lookup", unique: true });
      await model.insertAsync({ slug: "one" });

      assert.deepEqual(model.indexErrors, []);
      const indexes = await model.collection.rawCollection().indexes();
      assert.ok(
        indexes.some((index: any) => index.name === "slug_lookup"),
        "index should carry the requested name",
      );
    });

    it("still fails writes when the index itself could not be built", async function () {
      if (Meteor.isClient) {
        this.skip();
        return;
      }

      const model = new Model({
        name: `test_index_unbuildable_${Random.id()}`,
        schema: z.object({ email: nonEmptyString }),
      });
      testModels.add(model);

      // Duplicates already in the collection: a unique index cannot be built,
      // so the constraint the caller asked for is not in force
      await model.insertAsync({ email: "dupe@example.test" });
      await model.insertAsync({ email: "dupe@example.test" });

      const { logs } = await captureLogs(async () => {
        model.addIndex({ email: 1 }, { unique: true });
        await assert.isRejected(
          model.insertAsync({ email: "another@example.test" }),
          /failed to create index "email_1"/,
        );
      });

      assert.strictEqual(model.indexErrors.length, 1);
      assert.include(model.indexErrors[0]!.message, model.name);
      assert.strictEqual(logs.length, 1);
    });
  });
});
