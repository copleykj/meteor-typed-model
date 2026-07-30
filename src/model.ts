import { Meteor } from "meteor/meteor";
import { Mongo, MongoInternals } from "meteor/mongo";
import type {
  Document,
  IndexDirection,
  IndexSpecification,
  CreateIndexesOptions,
} from "mongodb";
import { z } from "zod";
import {
  IsInsert,
  IsUpdate,
  IsUpsert,
  isDenyUntrusted,
  stringId,
} from "./customTypes";
import type { MongoRecordZodType } from "./generateJsonSchema";
import generateJsonSchema, { catchallOf } from "./generateJsonSchema";
import validateSchema from "./validateSchema";
import type { AllowRules, DenyRules } from "./allowDeny";
import {
  formatValidationErrorForClient,
  isInsecureMode,
} from "./allowDeny";

export type Selector<T extends Document> =
  | Mongo.Selector<T>
  | string
  | Mongo.ObjectID;
// Narrows result fields by the selector's literal values ({status: "active"}
// → status: "active"). A selector value that is NOT a literal of the field's
// type — a query operator like {$lte: 0} or {$elemMatch: …} — must leave the
// field's type alone rather than collapse it to `never`.
export type SelectorToResultType<
  T extends Document,
  S extends Selector<T>,
> = S extends string
  ? T & { _id: S }
  : S extends Mongo.ObjectID
  ? T & { _id: S }
  : z.util.Flatten<
    T & { [K in keyof S & keyof T]: S[K] extends T[K] ? S[K] : T[K] }
  >;

export type FieldsOf<T> = {
  [_K in keyof T]?: 1 | 0;
};

// The default field projection when none is passed: every field selected. If a
// query method's F parameter were left to fall back to its FieldsOf constraint
// (whose values are all `1 | 0 | undefined`), every field in the result type
// would resolve to `never`, silently destroying type safety on unprojected
// queries.
//
// `-?` strips the optional modifier the homomorphic mapping would otherwise
// preserve: an optional field's projection entry would be `1 | undefined`,
// fail SelectedFields' `extends 1` test, and type the field `never`. The
// result types optional fields as `T[K]` (which still includes `undefined`),
// i.e. required-but-possibly-undefined rather than absent.
export type AllFieldsOf<T> = {
  [_K in keyof T]-?: 1;
};

export type SelectedFields<T, F extends FieldsOf<T>> = {
  [K in keyof F]: F[K] extends 1 ? K extends keyof T ? T[K] : never : never;
};

// The discriminated union of zod 4 internal defs. Switching on `def.type`
// narrows to the specific def shape.
type AnyDef = z.core.$ZodTypes["_zod"]["def"];

function defOf(schema: z.core.$ZodType): AnyDef {
  return (schema as z.core.$ZodTypes)._zod.def;
}

// Walk the schema and adjust the schema to match an update operation (not the
// top-level, but the individual objects on $set or similar). This means
// changing defaults into transforms that are only applied on inserts and
// upserts and relaxing most constraints on container types - make everything
// optional, remove length requirements on arrays, etc, but leave effects and
// constraints on scalars in place. This matches what we need to parse (and
// potentially apply transforms to) an update modifier.
//
// It's OK if any of these would accept _more_ than Mongo would accept, so long
// as they accept _at least_ what Mongo would accept.
// Schemas currently being relaxed, keyed by identity. A recursive schema --
// zod 4's getter idiom (`get child() { return Node.optional() }`) as much as
// z.lazy() -- reaches itself again partway through relaxation, and the wrapper
// cases below recurse where they used to bottom out, so relaxation has to
// notice the cycle or it blows the stack.
const relaxationsInProgress = new WeakMap<
  z.core.$ZodType,
  { result?: z.ZodType }
>();

export function relaxSchema(schema: z.ZodType): z.ZodType {
  const pending = relaxationsInProgress.get(schema);
  if (pending) {
    // Already relaxing this schema higher up the stack: hand back a lazy
    // reference to the result it will produce, which closes the cycle without
    // recursing (z.lazy defers to parse time, by which point it is set).
    return z.lazy(() => {
      if (!pending.result) {
        throw new Error(
          "typed:model: recursive schema relaxation did not resolve",
        );
      }
      return pending.result;
    });
  }
  const entry: { result?: z.ZodType } = {};
  relaxationsInProgress.set(schema, entry);
  try {
    const relaxed = relaxSchemaInner(schema);
    entry.result = relaxed;
    return relaxed;
  } finally {
    // Not a cache: only the in-progress cycle needs the entry, and the lazy
    // above closes over it rather than looking it up again
    relaxationsInProgress.delete(schema);
  }
}

function relaxSchemaInner(schema: z.ZodType): z.ZodType {
  const def = defOf(schema);
  switch (def.type) {
    case "object": {
      const newShape: Record<string, z.ZodType> = {};
      for (const [key, fieldSchema] of Object.entries(def.shape)) {
        newShape[key] = relaxSchema(fieldSchema as z.ZodType);
      }
      return z.looseObject(newShape).optional();
    }
    case "array": {
      const element = def.element as z.ZodType;
      // Depending on how we're manipulating the array, it can either be:
      // - A record of stringified numbers to elements (not actually, but this
      //   is what we end up with from getSchemaForField)
      // - An object with an $each field mapping to an array (for $push)
      // - An array (for $set)
      // - A single element (for $push)
      //
      // (Note that order here matters - zod will accept the first schema that
      // matches)
      return z
        .union([
          z.record(z.coerce.number(), relaxSchema(element)).optional(),
          z
            .looseObject({ $each: z.array(relaxSchema(element)) })
            .optional(),
          relaxSchema(element).optional(),
          z.array(relaxSchema(element)).optional(),
        ])
        .optional();
    }
    // Covers both z.union and z.discriminatedUnion
    case "union":
      return z
        .union(def.options.map((option) => relaxSchema(option as z.ZodType)))
        .optional();
    case "intersection":
      return z
        .intersection(
          relaxSchema(def.left as z.ZodType),
          relaxSchema(def.right as z.ZodType),
        )
        .optional();
    case "tuple":
      return z
        .tuple(
          def.items.map((item) => relaxSchema(item as z.ZodType)) as [
            z.ZodType,
            ...z.ZodType[],
          ],
        )
        .optional();
    case "record":
      return z
        .record(
          def.keyType as z.ZodType<string, string>,
          relaxSchema(def.valueType as z.ZodType),
        )
        .optional();
    case "default": {
      const { innerType } = def;
      return relaxSchema(innerType as z.ZodType).transform((v: unknown) => {
        if (v !== undefined) return v;
        if (
          IsInsert.getOrNullIfOutsideFiber() ||
          IsUpsert.getOrNullIfOutsideFiber()
        ) {
          // In zod 4, defaultValue on the def is re-evaluated per access, so
          // function defaults (e.g. timestamp clocks) stay fresh
          return def.defaultValue;
        }
        return undefined;
      });
    }
    // zod 4 gives .prefault() its own def type, so without this case it fell
    // through to the default branch, which returned the *live* prefault schema
    // (it parses undefined successfully). The top-level relaxed object parse
    // evaluates every key in the shape, including keys absent from the
    // modifier, so the prefault materialized its value out of `undefined` and
    // rode along in the parsed $set -- silently overwriting the stored
    // subdocument on every unrelated update. See issue #2.
    case "prefault": {
      // Unlike `default`, a prefault value is an *input* value: zod feeds it
      // through the inner schema, so nested defaults and transforms still
      // apply. Substituting it before the (relaxed) inner schema rather than
      // after preserves that.
      const relaxedInner = relaxSchema(def.innerType as z.ZodType);
      return z.preprocess((v: unknown) => {
        if (v !== undefined) return v;
        if (
          IsInsert.getOrNullIfOutsideFiber() ||
          IsUpsert.getOrNullIfOutsideFiber()
        ) {
          // Read per parse: like defaultValue, this may be a getter
          return def.defaultValue;
        }
        // Updates leave the field alone. Every relaxed schema accepts
        // undefined, and zod omits an absent key whose parsed value is
        // undefined, so nothing reaches the $set.
        return undefined;
      }, relaxedInner);
    }
    // Wrapper types below. Every one of them keeps the data shape on an inner
    // schema, and every one of them used to fall through to the default branch
    // -- which returns the schema *unrelaxed* whenever it accepts `undefined`
    // (true for optional/nullish/catch) and otherwise just wraps it in
    // .optional(). Either way the strict inner object survived, so a dotted
    // $set into a wrapped subdocument ({"foo.a": "x"}) was parsed against the
    // full object schema and rejected for the keys the modifier didn't carry.
    //
    // None of them re-wraps the relaxed inner in .optional(). Every branch of
    // this function already returns something that accepts undefined, so it
    // would be redundant for acceptance -- and it is actively harmful for
    // materialization: zod's handleOptionalResult (v4/core/schemas.js) DISCARDS
    // a value whose payload carries `fallback`, and $ZodTransform sets that
    // flag unconditionally. Since a relaxed `default` is a transform, an extra
    // ZodOptional anywhere above it silently dropped the default from
    // $setOnInsert, so an upsert-insert created documents missing fields that
    // insertAsync fills in.
    // `nonoptional` is relaxed away entirely: updates carry a subset of the
    // document, so a value that is required in the stored document may
    // legitimately be absent from a modifier. `readonly` is not re-applied
    // either -- relaxed schemas only ever parse update modifiers, and
    // re-freezing the parsed $set values on the way to Mongo buys nothing.
    case "optional":
    case "nonoptional":
    case "readonly":
      return relaxSchema(def.innerType as z.ZodType);
    // Covers .nullish() too: zod 4 builds it as optional(nullable(T))
    case "nullable":
      return relaxSchema(def.innerType as z.ZodType).nullable();
    case "catch": {
      // The relaxed inner accepts undefined, so an absent key no longer trips
      // the catch. Left unrelaxed it did trip, materializing catchValue into
      // the parsed $set and overwriting the stored field on every unrelated
      // update -- the same data-loss bug as prefault above.
      const relaxedInner = relaxSchema(def.innerType as z.ZodType);
      return (relaxedInner as z.ZodType)
        .catch(def.catchValue as any)
        .transform((v: unknown) => {
          if (v !== undefined) return v;
          if (
            IsInsert.getOrNullIfOutsideFiber() ||
            IsUpsert.getOrNullIfOutsideFiber()
          ) {
            // …but an insert or upsert-insert must still get the catch value,
            // as a strict insert would. Parse it out of the original schema so
            // zod builds it with a real catch context rather than a synthetic
            // one -- a catchValue callback may read ctx.error.issues.
            return materializeFromStrict(schema);
          }
          return undefined;
        });
    }
    case "lazy": {
      // Relax on first parse, not now: the getter may close over a schema that
      // is still being defined (recursive schemas), and relaxing eagerly would
      // recurse forever. Memoized so repeated parses don't rebuild it.
      let relaxed: z.ZodType | undefined;
      const getter = def.getter as () => z.ZodType;
      return z.lazy(() => (relaxed ??= relaxSchema(getter())));
    }
    case "pipe": {
      // A .transform() chain is a ZodPipe whose `in` is the schema and whose
      // `out` is the transform. Relax the input side and keep the transform.
      //
      // Two things this must not do:
      // - wrap the result in .optional(): that would short-circuit the
      //   transform for absent keys, and the auto-managed custom types
      //   (updatedTimestamp, updatedUser) do their work precisely when the
      //   incoming value is undefined.
      // - rebuild a codec: its def also carries transform/reverseTransform,
      //   which z.pipe() would drop, silently losing the encode direction.
      if ("transform" in def && def.transform) {
        return schema;
      }
      // z.preprocess(fn, schema) is also a ZodPipe, but the other way round:
      // `in` is the preprocessing transform and the data shape is on `out`.
      // Relaxing `in` there would leave the strict schema in place, and
      // unwrapSchemaForTraversal follows `out` for these, so a dotted $set
      // would resolve to a strict field schema and fail confusingly.
      if (defOf(def.in as z.ZodType).type === "transform") {
        return z.pipe(def.in as z.ZodType, relaxSchema(def.out as z.ZodType));
      }
      const relaxedIn = relaxSchema(def.in as z.ZodType);
      // Chains that parse undefined without complaint reach their transform
      // with it, and the auto-managed custom types (updatedTimestamp,
      // updatedUser) do their work precisely then -- so their relaxed form
      // must keep feeding undefined through the transform.
      if (acceptsUndefined(schema)) {
        return z.pipe(relaxedIn, def.out as z.ZodType);
      }
      // Everything else: the transform was never written to run on an absent
      // value, and a transform that builds a value out of undefined would ride
      // along in every $set. Relaxing the input side alone isn't enough to keep
      // it skipped -- that makes the pipe optin-optional, and zod's .optional()
      // delegates to an optional inner instead of short-circuiting. Restoring
      // the rejection with z.nonoptional() lets the outer .optional()
      // short-circuit as it did before, while the relaxed input still accepts
      // the partial document a dotted $set produces.
      return z
        .pipe(z.nonoptional(relaxedIn), def.out as z.ZodType)
        .optional();
    }
    default:
      return acceptsUndefined(schema) ? schema : schema.optional();
  }
}

// zod throws this (rather than returning a result) when a schema can only be
// parsed asynchronously -- z.promise, async refinements, async transforms.
function isAsyncParseError(error: any): boolean {
  return (
    error?.constructor?.name === "$ZodAsyncError" ||
    /synchronous parse/i.test(String(error?.message ?? ""))
  );
}

// Parse `undefined` out of a schema for the insert/upsert path, ignoring a
// schema that can't produce a value synchronously.
function materializeFromStrict(schema: z.ZodType): unknown {
  try {
    const result = schema.safeParse(undefined);
    return result.success ? result.data : undefined;
  } catch (e) {
    return undefined;
  }
}

// Whether a schema parses `undefined` successfully. The probe runs once, at
// Model construction, outside any operation context -- so it has to
// distinguish "parsed, with issues" from "threw", or a schema whose own code
// throws under probe conditions gets misclassified forever.
function acceptsUndefined(schema: z.ZodType): boolean {
  try {
    return schema.safeParse(undefined).success;
  } catch (e) {
    if (isAsyncParseError(e)) {
      // Can't be probed synchronously. Classify it as rejecting undefined,
      // which keeps absent values away from the schema entirely.
      console.warn(
        "typed:model: a schema can only be parsed asynchronously, so " +
        "relaxation could not determine whether it accepts undefined; " +
        "treating it as if it does not. Async refinements and transforms on " +
        "fields are best avoided in a Model schema.",
      );
      return false;
    }
    // The probe reached the schema's own code -- meaning it *does* process
    // undefined -- and that code threw. A transform calling Meteor.userId()
    // at server startup does exactly this. Classify it as accepting
    // undefined: the transform then keeps running on updates, where the
    // context it wants exists. Treating it as rejecting undefined would
    // silently skip it forever, which is how such a field ends up never
    // being populated at all.
    console.warn(
      "typed:model: a schema threw while being probed with undefined during " +
      `relaxation: ${(e as any)?.message ?? String(e)}. Treating it as ` +
      "accepting undefined so its transform still runs on updates. If the " +
      "transform depends on an operation context (Meteor.userId(), say), " +
      "guard it -- see CustomTypes.updatedUser.",
    );
    return true;
  }
}

// Wrapper types that keep the data shape on an inner schema, peeled so that
// getSchemaForField can look a field up through them. relaxSchema legitimately
// produces these -- a relaxed `default` or `prefault` is a ZodPipe, a relaxed
// optional object is a ZodOptional -- so without this a dotted path two or more
// levels deep ({"cfp.window.start": …}) threw "Unable to traverse schema type
// pipe" instead of resolving the field.
function unwrapSchemaForTraversal(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = defOf(current);
    switch (def.type) {
      case "optional":
      case "nullable":
      case "nonoptional":
      case "readonly":
      case "catch":
      case "default":
      case "prefault":
        current = def.innerType as z.ZodType;
        break;
      case "lazy":
        current = (def.getter as () => z.ZodType)();
        break;
      case "pipe":
        // A transform chain keeps the data shape on `in`; a preprocess wrapper
        // (how a relaxed prefault is built) keeps it on `out`.
        current =
          defOf(def.in as z.ZodType).type === "transform"
            ? (def.out as z.ZodType)
            : (def.in as z.ZodType);
        break;
      default:
        return current;
    }
  }
}

export function flattenSchemas(schemas: z.ZodType[]): z.ZodType {
  const [first, second, ...rest] = schemas.filter(
    (s) => !(s instanceof z.ZodNever),
  );
  if (!first) {
    return z.never();
  }

  if (!second) {
    return first;
  }

  return z.union([first, second, ...rest]);
}

export function getSchemaForField(
  schema: z.ZodType,
  field: string,
): z.ZodType {
  const def = defOf(unwrapSchemaForTraversal(schema));
  switch (def.type) {
    case "object":
      if (field in def.shape) {
        return def.shape[field] as z.ZodType;
      }
      return z.never();
    // Covers both z.union and z.discriminatedUnion
    case "union":
      return flattenSchemas(
        def.options.flatMap((option) => {
          return getSchemaForField(option as z.ZodType, field);
        }),
      );
    case "intersection":
      return flattenSchemas(
        [def.left, def.right].flatMap((option) => {
          return getSchemaForField(option as z.ZodType, field);
        }),
      );
    case "tuple": {
      let index;
      try {
        index = parseInt(field, 10);
      } catch (e) {
        return z.never();
      }
      return (def.items[index] as z.ZodType) ?? z.never();
    }
    case "array": {
      try {
        parseInt(field, 10);
        // if the field is a number, it's a valid array index
        return def.element as z.ZodType;
      } catch (e) {
        return z.never();
      }
    }
    case "record":
      if ((def.keyType as z.ZodType).safeParse(field).success) {
        return def.valueType as z.ZodType;
      } else {
        return z.never();
      }
    default:
      throw new Error(`Unable to traverse schema type ${def.type}`);
  }
}

// Mongo's ways of naming a position in an array: an index, the positional
// operator, or a filtered positional operator.
function isArrayPosition(part: string): boolean {
  return /^\d+$/.test(part) || part === "$" || /^\$\[.*\]$/.test(part);
}

/**
 * Whether the schema knows about a dotted field path — a `$set` key, or a key
 * of a document being inserted.
 *
 * Client writes need this because neither parse can see an off-schema field: a
 * zod object *strips* unknown keys rather than rejecting them, and the relaxed
 * schemas an update is parsed against are deliberately loose (a modifier's
 * top-level keys are operators, so relaxSchema has to tolerate keys that aren't
 * in the shape at all). Both parses therefore succeed while the unknown field
 * rides along into the document.
 *
 * A path the walk cannot decide is reported as known. The gate is here to catch
 * typos and injected fields; a schema it can't read must not lock an app out of
 * its own collection.
 */
export function schemaKnowsPath(schema: z.ZodType, path: string): boolean {
  const [head, ...rest] = path.split(".");
  if (!head) {
    return true;
  }

  let def: AnyDef;
  try {
    def = defOf(unwrapSchemaForTraversal(schema));
  } catch (e) {
    return true;
  }

  // Resolve the rest of the path against the schema of the field we just
  // stepped into
  const descend = (field: z.core.$ZodType | undefined): boolean => {
    if (!field || defOf(field).type === "never") {
      return false;
    }
    return (
      rest.length === 0 || schemaKnowsPath(field as z.ZodType, rest.join("."))
    );
  };

  switch (def.type) {
    case "object": {
      const shape = def.shape as Record<string, z.core.$ZodType>;
      if (head in shape) {
        return descend(shape[head]);
      }
      // An object that accepts unknown keys (loose/passthrough, or a typed
      // catchall) knows this one by definition; validating its value is the
      // parse's job, not this walk's.
      const catchall = catchallOf(def as z.core.$ZodObjectDef);
      return catchall ? descend(catchall) : false;
    }
    // Covers both z.union and z.discriminatedUnion: any member that knows the
    // path makes it a legitimate write
    case "union":
      return (def.options as z.core.$ZodType[]).some((option) =>
        schemaKnowsPath(option as z.ZodType, path),
      );
    case "intersection":
      return [def.left, def.right].some((side) =>
        schemaKnowsPath(side as z.ZodType, path),
      );
    case "record":
      return (def.keyType as z.ZodType).safeParse(head).success
        ? descend(def.valueType as z.core.$ZodType)
        : false;
    case "array":
      return isArrayPosition(head) ? descend(def.element as z.core.$ZodType) : false;
    case "tuple": {
      if (!isArrayPosition(head)) {
        return false;
      }
      // A positional operator doesn't say which element it lands on
      if (!/^\d+$/.test(head)) {
        return true;
      }
      return descend((def.items as z.core.$ZodType[])[Number(head)]);
    }
    default:
      return true;
  }
}

export async function parseMongoOperationAsync(
  relaxedSchema: z.ZodType,
  operation: Record<string, any>,
  parsed: Record<string, any> = {},
  pathParts: string[] = [],
): Promise<any> {
  // The basic strategy is to:
  // - Pull out keys from operation that are not dot-separated
  // - Attempt to partial-ify the schema and apply it to just those keys
  // - Prefix the keys with pathParts
  // - Group dot-separated keys by the first part
  // - Recurse on each group

  const dotSeparatedKeys: Record<string, any> = {};
  const nonDotSeparatedKeys: Record<string, Record<string, any>> = {};
  for (const [key, value] of Object.entries(operation)) {
    const [prefix, next, ...rest] = key.split(".");
    if (prefix && next) {
      dotSeparatedKeys[prefix] = dotSeparatedKeys[prefix] || {};
      dotSeparatedKeys[prefix][[next, ...rest].join(".")] = value;
    } else {
      nonDotSeparatedKeys[key] = value;
    }
  }

  const parsedNonDotSeparatedKeys = (await relaxedSchema.parseAsync(
    nonDotSeparatedKeys,
  )) as Record<string, any>;
  for (const [key, value] of Object.entries(parsedNonDotSeparatedKeys)) {
    parsed[pathParts.concat(key).join(".")] = value;
  }

  for (const [prefix, suboperation] of Object.entries(dotSeparatedKeys)) {
    const subschema = getSchemaForField(relaxedSchema, prefix);
    await parseMongoOperationAsync(
      subschema,
      suboperation,
      parsed,
      pathParts.concat(prefix),
    );
  }

  return parsed;
}

const modifierIsWholeDoc = <T extends Document>(
  modifier: Mongo.Modifier<T>,
): modifier is T => {
  const keys = Object.keys(modifier);
  return keys.length > 0 && !keys.some((k) => k.startsWith("$"));
};

export async function parseMongoModifierAsync<
  Schema extends MongoRecordZodType,
>(
  // The already-relaxed version of Schema (see relaxSchema); relaxing loses
  // the precise schema type, so this is typed independently of Schema
  relaxedSchema: z.ZodType,
  modifier: Mongo.Modifier<z.input<Schema>>,
): Promise<Mongo.Modifier<z.output<Schema>>> {
  // Types should prevent passing a full document as a modifier to
  // {update,upsert}Async, but verify at runtime to be sure
  if (modifierIsWholeDoc(modifier)) {
    throw new Error("Cannot pass a full document as a modifier");
  }

  const parsed: any = {
    $set: await IsUpdate.withValue(true, () => {
      return parseMongoOperationAsync(relaxedSchema, modifier.$set ?? {});
    }),
    $setOnInsert: await IsUpsert.withValue(true, () => {
      return parseMongoOperationAsync(
        relaxedSchema,
        modifier.$setOnInsert ?? {},
      );
    }),
  };

  for (const [key, value] of Object.entries(modifier)) {
    switch (key) {
      case "$set":
      case "$setOnInsert":
        // we already handled these
        break;
      case "$push":
      case "$addToSet":
      case "$pull":
      case "$pullAll":
      case "$inc":
      case "$min":
      case "$max":
      case "$mul":
        parsed[key] = await parseMongoOperationAsync(relaxedSchema, value);
        break;
      case "$unset":
        // we can't do anything with these, so rely on the json-schema to
        // validate
        parsed[key] = value;
        break;
      default:
        throw new Error(`Unknown modifier ${key}`);
    }
  }

  // de-conflict $setOnInsert with other operators. Mongo rejects a modifier
  // that touches both a path and a descendant of it ("Updating the path 'cfp'
  // would create a conflict at 'cfp'"), so a $setOnInsert key has to give way
  // to a related path in another operator too, not just an identical one --
  // a dotted $set into a defaulted or prefaulted subdocument produces exactly
  // that pair.
  const pathsOverlap = (a: string, b: string) =>
    a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
  for (const key of Object.keys(parsed.$setOnInsert)) {
    for (const operator of Object.keys(parsed)) {
      if (operator === "$setOnInsert") {
        continue;
      }
      if (Object.keys(parsed[operator]).some((other) => pathsOverlap(key, other))) {
        delete parsed.$setOnInsert[key];
      }
    }
  }

  // remove empty operations
  if (Object.keys(parsed.$set).length === 0) {
    delete parsed.$set;
  }
  if (Object.keys(parsed.$setOnInsert).length === 0) {
    delete parsed.$setOnInsert;
  }

  return parsed;
}

// When we get a validation error, stringify the schema error message and tack
// it onto both the message and the first line of the stack trace so it's easier
// to find.
export function formatValidationError(error: unknown) {
  // Only format MongoDB errors on the server (MongoInternals.NpmModules is server-only)
  if (Meteor.isClient || !MongoInternals.NpmModules?.mongodb?.module) {
    return;
  }

  const { MongoError } = MongoInternals.NpmModules.mongodb.module;

  if (!(error instanceof MongoError)) {
    return;
  }

  if (error.code !== 121 /* DocumentValidationFailure */) {
    return;
  }

  if (
    !("errInfo" in error) ||
    !error.errInfo ||
    typeof error.errInfo !== "object" ||
    !("details" in error.errInfo) ||
    !error.errInfo.details ||
    typeof error.errInfo.details !== "object" ||
    !("schemaRulesNotSatisfied" in error.errInfo.details) ||
    !Array.isArray(error.errInfo.details.schemaRulesNotSatisfied)
  ) {
    return;
  }

  error.message += `: ${JSON.stringify(
    error.errInfo.details.schemaRulesNotSatisfied,
  )}`;
  error.stack = error.stack?.replace(/^.*$/m, error.message);
}

export type NormalizedIndexSpecification = readonly [string, IndexDirection][];

const AllowedIndexOptions = [
  "name",
  "unique",
  "sparse",
  "partialFilterExpression",
  "expireAfterSeconds",
] as const;
type AllowedIndexOptionsType = (typeof AllowedIndexOptions)[number];
export type IndexOptions = Pick<CreateIndexesOptions, AllowedIndexOptionsType>;
type NormalizedIndexOptions = [AllowedIndexOptionsType, any][];

export interface ModelIndexSpecification {
  index: NormalizedIndexSpecification;
  options: NormalizedIndexOptions;
  // JSON-serialize [index, options] to make it easier to compare against
  // existing indexes
  stringified: string;
}

function indexIsField(index: any): index is string {
  return typeof index === "string";
}

function indexIsFieldDirectionPair(
  index: any,
): index is readonly [string, IndexDirection] {
  return (
    Array.isArray(index) && index.length === 2 && typeof index[0] === "string"
  );
}

function indexIsObject(index: any): index is Record<string, IndexDirection> {
  return typeof index === "object" && index !== null && !Array.isArray(index);
}

function indexIsMap(index: any): index is Map<string, IndexDirection> {
  return index instanceof Map;
}

export function normalizeIndexSpecification(
  index: IndexSpecification,
): NormalizedIndexSpecification {
  // An index specification can be a:
  // - string
  // - array with the first element as field name and the second element as
  //   direction
  // - object with keys as field names and values as direction (note that ES2015
  //   and later preserves object insertion order for string keys)
  // - Map with keys as field names and values as direction
  // - An array mix-and-matching any of the above So we need to detect each of
  //   them and normalize to a single format (array of arrays)
  if (indexIsField(index)) {
    return [[index, 1]];
  } else if (indexIsFieldDirectionPair(index)) {
    return [index];
  } else if (indexIsObject(index)) {
    return Object.entries(index);
  } else if (indexIsMap(index)) {
    return [...index];
  } else {
    return index
      .map(normalizeIndexSpecification)
      .reduce((acc, val) => acc.concat(val), []);
  }
}

// MongoDB's auto-generated index name: each field and direction joined with
// underscores ({orgId: 1, slug: -1} -> "orgId_1_slug_-1"). The name is what a
// redefinition collides on, and what dropIndex() takes, so it's what a conflict
// message has to quote.
export function defaultIndexName(
  index: NormalizedIndexSpecification,
): string {
  return index.map(([field, direction]) => `${field}_${direction}`).join("_");
}

// MongoDB refuses to redefine an existing index: same name with a different
// spec is IndexKeySpecsConflict (86), the same key pattern under a different
// name is IndexOptionsConflict (85). Meteor's Collection.createIndexAsync
// catches the driver error and re-throws a Meteor.Error, which drops `code`
// and `codeName`, so the message has to be matched as well.
const IndexConflictCodes = [85, 86];
const IndexConflictCodeNames = /IndexKeySpecsConflict|IndexOptionsConflict/i;
const IndexConflictMessages =
  /an existing index has the same name|equivalent index already exists|index already exists with a different name|index must have unique name|indexkeyspecsconflict|indexoptionsconflict/i;

// Options whose value decides what the index actually enforces. If any of them
// differs from the index MongoDB already has, the index the caller declared is
// NOT in force, however healthy the collection looks -- a `unique` declaration
// landing on a non-unique index is silent constraint loss.
const ConstraintIndexOptions = [
  "unique",
  "sparse",
  "partialFilterExpression",
  "expireAfterSeconds",
] as const;

// `unique: false` and an absent `unique` mean the same thing to MongoDB, which
// omits falsey flags from listIndexes output
function normalizeIndexOptionValue(value: unknown): string | undefined {
  if (value === undefined || value === false) {
    return undefined;
  }
  return JSON.stringify(value);
}

export function isIndexConflictError(error: any): boolean {
  if (!error) {
    return false;
  }
  if (typeof error.code === "number" && IndexConflictCodes.includes(error.code)) {
    return true;
  }
  if (
    typeof error.codeName === "string" &&
    IndexConflictCodeNames.test(error.codeName)
  ) {
    return true;
  }
  return IndexConflictMessages.test(String(error.message ?? ""));
}

export function normalizeIndexOptions(
  options: CreateIndexesOptions,
): NormalizedIndexOptions {
  return Object.entries(options)
    .filter((v): v is [AllowedIndexOptionsType, any] => {
      return AllowedIndexOptions.includes(v[0] as any);
    })
    .sort();
}

export type ModelResultType<
  T extends Document,
  S extends Selector<T>,
  F extends FieldsOf<T>
> = SelectedFields<SelectorToResultType<T, S>, F>;

// Remove a (possibly nested) key, copying only the objects along the path and
// leaving the original untouched. Stops at anything that isn't a plain
// container: a protected field's parent is an object or it doesn't exist.
function deletePath<T extends Record<string, any>>(root: T, parts: string[]): T {
  const [head, ...rest] = parts;
  if (!head || !root || typeof root !== "object" || !(head in root)) {
    return root;
  }
  if (rest.length === 0) {
    const { [head]: _removed, ...remaining } = root;
    return remaining as T;
  }
  const child = root[head];
  if (!child || typeof child !== "object" || child.constructor !== Object) {
    return root;
  }
  const updated = deletePath(child as Record<string, any>, rest);
  return updated === child ? root : { ...root, [head]: updated };
}

export const AllModels = new Set<Model<any, any>>();

// Up to 2.2.0 the Model methods stamped this key into client-side writes and the
// protected-field deny rule treated it as proof that the write came from trusted
// code. It travelled inside the client's own document/modifier, so any client
// could stamp it themselves and write every protected field (see the 2.3.0
// CHANGELOG). Nothing trusts it any more; the deny rules only strip it, so that
// a client bundle built against an older release can't leave it behind in a
// stored document.
const LegacyTrustMarker = "_meteortypedmodelTrusted";

class Model<
  Schema extends MongoRecordZodType,
  IdSchema extends z.ZodType = typeof stringId,
> {
  name: string;

  schema: Schema extends z.ZodObject<
    infer Shape extends z.core.$ZodShape,
    infer Config extends z.core.$ZodObjectConfig
  >
    ? z.ZodObject<
      z.util.Extend<Shape, { _id: IdSchema }>,
      Config
    >
    : z.ZodIntersection<Schema, z.ZodObject<{ _id: IdSchema }>>;

  relaxedSchema: z.ZodType;

  collection: Mongo.Collection<z.output<this["schema"]>>;

  indexes: ModelIndexSpecification[] = [];

  // Index creations that failed, in declaration order. Each is also logged
  // when it happens; this is here so an app can assert on (or report) index
  // misconfiguration without scraping the console.
  indexErrors: Error[] = [];

  // Pending server-side index creations kicked off by addIndex(); awaited
  // by ensureIndexesCreated() at the start of every write.
  private indexCreations: Promise<unknown>[] = [];

  private allowRules: AllowRules<z.output<this["schema"]>>[] = [];
  private denyRules: DenyRules<z.output<this["schema"]>>[] = [];

  // Fields marked with denyUntrusted() that should not be modifiable by client code
  private protectedFields: Set<string> = new Set();

  // Track validator attachment promise for ensuring it completes before CRUD operations
  private validatorAttached: Promise<void> | null = null;

  // The collection parameter is deliberately Mongo.Collection<any>: wrapping an
  // existing collection (e.g. Meteor.users) is a primary use case, and
  // Collection's generic parameter is invariant, so no schema output type would
  // ever be assignable from a collection typed independently of this schema
  // (Collection<Meteor.User> vs Collection<z.output<Schema>>). The Model's own
  // typing takes over from here.
  constructor({ name, schema, idSchema, collection, attachValidator = false }: { name: string, schema: Schema, idSchema?: IdSchema, collection?: Mongo.Collection<any>, attachValidator?: boolean }) {
    this.schema =
      schema instanceof z.ZodObject
        ? schema.extend({ _id: idSchema ?? stringId })
        : (schema.and(z.object({ _id: idSchema ?? stringId })) as any);
    validateSchema(this.schema);
    this.name = name;
    this.relaxedSchema = relaxSchema(this.schema);
    // The property's type is phrased in terms of this["schema"], which the
    // constructor parameter can't reference; the two are equivalent
    this.collection = (collection ||
      new Mongo.Collection(name)) as Mongo.Collection<z.output<this["schema"]>>;
    AllModels.add(this);

    // Extract fields marked with denyUntrusted() for protection
    this.protectedFields = this.extractProtectedFields(this.schema);

    // Auto-apply deny rules for schema validation (collection2-style)
    // These rules only run for client-initiated operations, not server-side code
    this.setupValidationDenyRules();

    // Handle insecure mode by adding permissive allow rules
    if (isInsecureMode()) {
      this.setupInsecureModeAllowRules();
    }

    // Kick off validator attachment if enabled (server-side only). Constructors
    // can't be async, so a failure can't be thrown from here -- it is re-thrown
    // by ensureValidatorAttached() on the first CRUD operation instead. The
    // no-op catch marks the rejection as handled so Node doesn't treat it as an
    // unhandled rejection while no operation is awaiting it.
    if (Meteor.isServer && attachValidator) {
      this.validatorAttached = this.attachValidator();
      this.validatorAttached.catch(() => { /* surfaced via ensureValidatorAttached() */ });
    }
  }

  /**
   * Set up the deny rules that guard client-initiated (DDP) writes. Meteor runs
   * them in registration order and awaits promise-returning rules, and the
   * document/modifier they receive is the very object that goes on to Mongo —
   * so a rule can both reject a write and correct it.
   *
   * First deny: protected fields (denyUntrusted). Any protected field a client
   * touches is refused, with no exception and no bypass. The values of those
   * fields are the server's to compute, which is what the third rule does — the
   * client is never asked for them and never believed about them.
   *
   * Second deny: reserved for app-visible ordering; see the note below.
   *
   * Third deny: validation, and materialization of the schema-managed values
   * for protected fields.
   */
  private setupValidationDenyRules(): void {
    // First deny rule: Check protected fields (denyUntrusted)
    // This deny rule actually denies (returns true) if client tries to modify protected fields
    this.collection.deny({
      insert: (userId, doc: any) => {
        // A trust marker in the payload proves nothing: it is the client's own
        // data. Strip it so it can't be stored, then check the document like
        // any other.
        delete doc[LegacyTrustMarker];

        // Check if any protected fields are being set
        if (this.protectedFields.size === 0) return false;

        for (const field of this.protectedFields) {
          // Check top-level fields and nested fields (dot notation)
          const fieldParts = field.split(".");
          let value: any = doc;
          let exists = true;

          for (const part of fieldParts) {
            if (value && typeof value === "object" && part in value) {
              value = value[part];
            } else {
              exists = false;
              break;
            }
          }

          // If the field exists and has a value (not undefined), deny the insert
          if (exists && value !== undefined) {
            throw new Meteor.Error(
              "untrusted-field-modification",
              `Cannot modify protected field '${field}' from client code`,
              field,
            );
          }
        }

        return false;
      },
      update: (userId, doc, fieldNames, modifier: any) => {
        // As on insert: strip the marker, trust nothing about it
        for (const operand of Object.values(modifier)) {
          if (operand && typeof operand === "object") {
            delete (operand as Record<string, unknown>)[LegacyTrustMarker];
          }
        }
        // Mongo rejects an empty operand, and stripping the marker can leave
        // one behind (a client bundle from an older release sends the marker as
        // a $set key of its own)
        for (const [operator, operand] of Object.entries(modifier)) {
          if (
            operand &&
            typeof operand === "object" &&
            Object.keys(operand).length === 0
          ) {
            delete modifier[operator];
          }
        }

        // Check if any protected fields are in the modifier
        if (this.protectedFields.size === 0) return false;

        const modifiedFields = this.extractModifiedFields(modifier);

        for (const modifiedField of modifiedFields) {
          const protectedField = this.collidingProtectedField(modifiedField);
          if (protectedField) {
            throw new Meteor.Error(
              "untrusted-field-modification",
              `Cannot modify protected field '${protectedField}' from client code`,
              protectedField,
            );
          }
        }

        return false;
      },
      remove: () => {
        // No protected field checks needed for remove
        return false;
      },
    });

    // Second deny rule: kept as a registered no-op. Validation and cleaning
    // both happen in the third rule (they share one parse), but an app's own
    // rules are appended after these, and dropping a registration would shift
    // the order in which they run.
    this.collection.deny({
      insert: () => false,
      update: () => false,
      remove: () => false,
    });

    // Third deny rule: validate against the schema, and fill in the
    // schema-managed values for protected fields.
    //
    // Both are async: the modifier-aware parse is (it is the same
    // parseMongoModifierAsync the server's own write methods use), and Meteor 3
    // awaits a promise-returning rule. @types/meteor still types the callbacks
    // as returning a bare boolean, hence the cast (the package's own
    // AllowRules/DenyRules types have the accurate signature).
    this.collection.deny({
      insert: async (_userId: string | null, doc: any) => {
        try {
          this.assertPathsAreOnSchema(Object.keys(doc), "insert");
          for (const [key, value] of Object.entries(doc)) {
            this.assertNestedPathsAreOnSchema(value, [key], "insert");
          }

          // The operation context is what makes the auto-managed custom types
          // produce a value (createdAt/createdBy and friends), so the parse
          // that decides what those fields should hold has to run inside it,
          // exactly as insertAsync does.
          const result = await IsInsert.withValue(true, () =>
            this.schema.safeParseAsync(doc),
          );
          if (!result.success) {
            throw formatValidationErrorForClient(result.error, "insert");
          }
          this.materializeProtectedFieldsIntoDoc(
            doc,
            result.data as Record<string, any>,
          );
          return false;
        } catch (error) {
          // Re-throw Meteor.Error, convert others
          if (error instanceof Meteor.Error) {
            throw error;
          }
          throw new Meteor.Error(
            "validation-error",
            "Document failed validation",
            String(error),
          );
        }
      },
      update: async (
        _userId: string | null,
        _doc: unknown,
        _fieldNames: string[],
        modifier: any,
      ) => {
        try {
          // A modifier's top-level keys are operators, so parsing it against
          // the (relaxed) document schema exercises no field at all: every key
          // in the shape is absent, every relaxed field accepts undefined, and
          // the parse always succeeds. Up to 2.2.0 that was the whole of the
          // update-side validation, which is to say there was none (see the
          // 2.3.0 CHANGELOG). parseMongoModifierAsync is the modifier-aware
          // path the server's own writes go through: it knows $set from $inc,
          // resolves dotted keys against subdocument schemas, and parses each
          // operand against the field's schema.
          for (const [operator, operand] of Object.entries(modifier)) {
            if (!operand || typeof operand !== "object") {
              continue;
            }
            this.assertPathsAreOnSchema(
              Object.keys(operand),
              "update",
              operator,
            );
          }

          const parsed = await parseMongoModifierAsync(
            this.relaxedSchema,
            modifier,
          );

          await this.assertUnsetIsLegal(modifier);

          this.materializeProtectedFieldsIntoModifier(modifier, parsed);
          return false;
        } catch (error) {
          if (error instanceof Meteor.Error) {
            throw error;
          }
          if (error instanceof z.ZodError) {
            throw formatValidationErrorForClient(error, "update");
          }
          throw new Meteor.Error(
            "validation-error",
            "Document failed validation",
            String(error),
          );
        }
      },
      remove: () => {
        // No validation needed for remove
        return false;
      },
    } as any);
  }

  /**
   * The protected field, if any, that a client-supplied path collides with:
   * the field itself, something underneath it, or the object that contains it.
   */
  private collidingProtectedField(path: string): string | undefined {
    for (const protectedField of this.protectedFields) {
      if (
        path === protectedField ||
        path.startsWith(`${protectedField}.`) ||
        protectedField.startsWith(`${path}.`)
      ) {
        return protectedField;
      }
    }
    return undefined;
  }

  /**
   * Reject client-supplied paths the schema doesn't know about. See
   * schemaKnowsPath for why neither parse catches them.
   */
  private assertPathsAreOnSchema(
    paths: string[],
    operation: "insert" | "update",
    operator?: string,
  ): void {
    for (const path of paths) {
      if (schemaKnowsPath(this.schema, path)) {
        continue;
      }
      throw new Meteor.Error(
        "validation-error",
        `Document failed validation for ${operation}`,
        JSON.stringify({
          issues: [
            {
              path,
              message: `Unrecognized field '${path}'${
                operator ? ` in ${operator}` : ""
              }`,
              code: "unrecognized_keys",
            },
          ],
        }),
      );
    }
  }

  // Insert carries a whole document rather than dotted paths, so the off-schema
  // check has to walk it. Only plain objects are descended into: anything else
  // (a Date, a Uint8Array, an array's elements) is a value the parse validates,
  // not a place fields hide.
  private assertNestedPathsAreOnSchema(
    value: unknown,
    path: string[],
    operation: "insert" | "update",
  ): void {
    if (
      !value ||
      typeof value !== "object" ||
      (value as object).constructor !== Object
    ) {
      return;
    }
    const keys = Object.keys(value as Record<string, unknown>);
    this.assertPathsAreOnSchema(
      keys.map((key) => path.concat(key).join(".")),
      operation,
    );
    for (const key of keys) {
      this.assertNestedPathsAreOnSchema(
        (value as Record<string, unknown>)[key],
        path.concat(key),
        operation,
      );
    }
  }

  /**
   * `$unset` is the one operator parseMongoModifierAsync passes through
   * untouched — there is no value to parse — so what it would leave behind is
   * checked here: a field the schema fills in (required, defaulted, or
   * auto-managed) cannot be removed from the document by a client.
   */
  private async assertUnsetIsLegal(modifier: Record<string, any>): Promise<void> {
    const unset = modifier.$unset;
    if (!unset || typeof unset !== "object") {
      return;
    }
    for (const path of Object.keys(unset)) {
      const field = this.strictSchemaForPath(path);
      if (!field) {
        // Nothing to compare against; the off-schema check has already had its
        // say about this path
        continue;
      }
      const result = await IsUpdate.withValue(true, () =>
        field.safeParseAsync(undefined),
      );
      if (!result.success || result.data !== undefined) {
        throw new Meteor.Error(
          "validation-error",
          "Document failed validation for update",
          JSON.stringify({
            issues: [
              {
                path,
                message: `Cannot unset field '${path}': the schema requires a value`,
                code: "invalid_type",
              },
            ],
          }),
        );
      }
    }
  }

  // The unrelaxed schema for a dotted path, or undefined when the path can't be
  // resolved. Unlike the relaxed schema this still says whether a field is
  // required, which is what $unset has to know.
  private strictSchemaForPath(path: string): z.ZodType | undefined {
    let current: z.ZodType = this.schema as unknown as z.ZodType;
    for (const part of path.split(".")) {
      try {
        current = getSchemaForField(current, part);
      } catch (e) {
        return undefined;
      }
      if (defOf(current).type === "never") {
        return undefined;
      }
    }
    return current;
  }

  /**
   * Fill in the schema's own values for protected fields on a client-initiated
   * write.
   *
   * The client strips protected fields before sending (see
   * withoutProtectedFields) and the first deny rule refuses any that arrive
   * anyway, so this is what keeps them populated: `updatedAt`, `updatedBy`,
   * `createdAt`, `isAdmin: false` — whatever the schema materializes for a
   * field the write does not carry. The value is computed here, on the server,
   * by the same parse the server's own write methods use, so a client cannot
   * influence it.
   *
   * The parsed modifier already holds them: parseMongoOperationAsync evaluates
   * every key of the schema's shape, including absent ones, which is precisely
   * how a server-side updateAsync materializes updatedAt.
   */
  private materializeProtectedFieldsIntoModifier(
    modifier: Record<string, any>,
    parsed: Record<string, any>,
  ): void {
    for (const field of this.protectedFields) {
      const value = parsed.$set?.[field];
      if (value === undefined) {
        continue;
      }
      // Never fight the client's own write for a path: Mongo rejects a modifier
      // that touches both a path and a descendant of it. (The first rule has
      // already refused any modifier that names a protected field, so this only
      // guards against an ancestor -- a $set of the object containing it.)
      if (this.modifierTouchesPath(modifier, field)) {
        continue;
      }
      modifier.$set = { ...(modifier.$set ?? {}), [field]: value };
    }
  }

  private modifierTouchesPath(
    modifier: Record<string, any>,
    path: string,
  ): boolean {
    for (const operand of Object.values(modifier)) {
      if (!operand || typeof operand !== "object") {
        continue;
      }
      for (const key of Object.keys(operand as Record<string, unknown>)) {
        if (
          key === path ||
          key.startsWith(`${path}.`) ||
          path.startsWith(`${key}.`)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  // The insert equivalent: the parsed document holds the materialized values.
  // A nested protected field is only filled in when the document already
  // carries its parent object -- when it doesn't, the field is absent along
  // with everything else under that parent, and inventing the parent here would
  // store a different object than the schema's own default for it.
  private materializeProtectedFieldsIntoDoc(
    doc: Record<string, any>,
    parsed: Record<string, any>,
  ): void {
    for (const field of this.protectedFields) {
      const parts = field.split(".");
      const leaf = parts[parts.length - 1]!;
      let source: any = parsed;
      let target: any = doc;
      let reachable = true;
      for (const part of parts.slice(0, -1)) {
        source = source?.[part];
        target = target?.[part];
        if (!target || typeof target !== "object") {
          reachable = false;
          break;
        }
      }
      if (!reachable) {
        continue;
      }
      const value = source?.[leaf];
      if (value === undefined) {
        continue;
      }
      target[leaf] = value;
    }
  }

  /**
   * Drop every protected field from a write that is about to leave the client.
   *
   * The Model methods parse before writing, and that parse materializes
   * schema-managed fields — `updatedAt`, defaults — including protected ones.
   * Sending them would be indistinguishable from a client setting them by hand,
   * which is the whole reason 2.2.0 needed a trust marker in the payload (and
   * the reason that marker was forgeable). So they are not sent: the server
   * computes them in the validation deny rule instead.
   *
   * Returns a value with the fields removed, sharing structure with the
   * original wherever nothing had to change.
   */
  private withoutProtectedFields<T extends Record<string, any>>(doc: T): T {
    let result: T = doc;
    for (const field of this.protectedFields) {
      result = deletePath(result, field.split("."));
    }
    return result;
  }

  // The modifier equivalent. A modifier's keys are whole dotted paths rather
  // than nested objects, so the protected ones are dropped operand by operand.
  private withoutProtectedFieldsInModifier<T extends Record<string, any>>(
    modifier: T,
  ): T {
    const result: Record<string, any> = {};
    for (const [operator, operand] of Object.entries(modifier)) {
      if (!operand || typeof operand !== "object") {
        result[operator] = operand;
        continue;
      }
      const kept = Object.fromEntries(
        Object.entries(operand as Record<string, unknown>).filter(
          ([key]) => !this.collidingProtectedField(key),
        ),
      );
      // Mongo rejects an empty operand
      if (Object.keys(kept).length > 0) {
        result[operator] = kept;
      }
    }
    return result as T;
  }

  /**
   * Set up permissive allow rules when insecure mode is active
   * This prevents accidentally locking down the collection during development
   */
  private setupInsecureModeAllowRules(): void {
    this.collection.allow({
      insert: () => true,
      update: () => true,
      remove: () => true,
    });
  }

  /**
   * Extract field paths that have been marked with denyUntrusted()
   * Walks the schema recursively to find all protected fields
   * @returns Set of field paths that should be protected from client modifications
   */
  private extractProtectedFields(schema: z.core.$ZodType, path: string[] = []): Set<string> {
    const protectedFields = new Set<string>();

    // Check if this schema itself is marked as protected
    if (isDenyUntrusted(schema)) {
      if (path.length > 0) {
        protectedFields.add(path.join("."));
      }
    }

    const def = defOf(schema);
    switch (def.type) {
      // Check each property
      case "object":
        for (const [key, value] of Object.entries(def.shape)) {
          const fieldProtected = this.extractProtectedFields(value, [...path, key]);
          fieldProtected.forEach(field => protectedFields.add(field));
        }
        break;

      // Check both sides
      case "intersection": {
        const leftProtected = this.extractProtectedFields(def.left, path);
        const rightProtected = this.extractProtectedFields(def.right, path);
        leftProtected.forEach(field => protectedFields.add(field));
        rightProtected.forEach(field => protectedFields.add(field));
        break;
      }

      // Unwrap and check inner
      case "optional":
      case "default":
      case "nullable": {
        const innerProtected = this.extractProtectedFields(def.innerType, path);
        innerProtected.forEach(field => protectedFields.add(field));
        break;
      }

      // Transform chains (.transform()) - the marker may be on the input side
      case "pipe": {
        const innerProtected = this.extractProtectedFields(def.in, path);
        innerProtected.forEach(field => protectedFields.add(field));
        break;
      }

      // Don't recurse into array elements - if the array field itself is
      // protected, we've already caught it at the parent level
      case "array":
      default:
        break;
    }

    return protectedFields;
  }

  /**
   * Extract all field names being modified from a MongoDB modifier
   * Handles all MongoDB update operators ($set, $push, $inc, etc.)
   * @param modifier - MongoDB modifier object
   * @returns Set of field paths being modified
   */
  private extractModifiedFields(modifier: Record<string, any>): Set<string> {
    const fields = new Set<string>();

    for (const operator in modifier) {
      if (typeof modifier[operator] === "object" && modifier[operator] !== null) {
        for (const field in modifier[operator]) {
          fields.add(field);
        }
      }
    }

    return fields;
  }

  /**
   * Ensure validator is attached before performing CRUD operations
   * Call this at the start of all write methods to avoid race conditions
   */
  private async ensureValidatorAttached(): Promise<void> {
    if (this.validatorAttached) {
      await this.validatorAttached;
    }
  }

  /**
   * Attach MongoDB JSON Schema validator to the collection
   * Handles both new collections (createCollection) and existing collections (collMod)
   * Rejects if attachment fails; the error is surfaced by ensureValidatorAttached()
   */
  private async attachValidator(): Promise<void> {
    const jsonSchema = generateJsonSchema(this.schema);
    const validator = { $jsonSchema: jsonSchema };

    try {
      // Try to create collection with validator (for new collections)
      await this.collection
        .rawDatabase()
        .createCollection(this.name, { validator });
    } catch (e: any) {
      // Collection already exists, use collMod to add/update validator
      if (e.code === 48 || e.codeName === 'NamespaceExists') {
        await this.collection
          .rawDatabase()
          .command({
            collMod: this.name,
            validator,
            validationLevel: 'strict',  // Validate all inserts and updates
            validationAction: 'error'   // Reject invalid documents
          });
      } else {
        // Any other error: throw and halt (per user preference)
        throw new Error(
          `Failed to attach validator to collection ${this.name}: ${e.message || String(e)}`
        );
      }
    }
  }

  async insertAsync(
    doc: z.input<this["schema"]>,
    options: {
      bypassSchema?: boolean | undefined;
    } = {},
  ): Promise<z.output<IdSchema>> {
    await this.ensureValidatorAttached();
    await this.ensureIndexesCreated();
    const { bypassSchema } = options;
    if (bypassSchema) {
      // bypassSchema is only available on the server
      if (Meteor.isClient) {
        throw new Meteor.Error(
          "not-authorized",
          "bypassSchema option is only available on the server",
        );
      }
      let raw: any = doc;
      if (!("_id" in doc)) {
        raw = { ...doc, _id: this.collection._makeNewID() };
      }
      try {
        await this.collection
          .rawCollection()
          .insertOne(raw, { bypassDocumentValidation: true });
        return raw._id;
      } catch (e) {
        formatValidationError(e);
        throw e;
      }
    }

    // On client: Check if user is trying to set protected fields directly
    if (Meteor.isClient && this.protectedFields.size > 0) {
      for (const field of this.protectedFields) {
        const fieldParts = field.split(".");
        let value: any = doc;
        let exists = true;

        for (const part of fieldParts) {
          if (value && typeof value === "object" && part in value) {
            value = value[part];
          } else {
            exists = false;
            break;
          }
        }

        if (exists && value !== undefined) {
          throw new Meteor.Error(
            "untrusted-field-modification",
            `Cannot modify protected field '${field}' from client code`,
            field,
          );
        }
      }
    }

    const parsed: z.output<Schema> = await IsInsert.withValue(
      true,
      async () => {
        return this.schema.parseAsync(doc);
      },
    );
    try {
      // The parse above materialized the schema's protected fields (defaults,
      // timestamps, the acting user). A client doesn't get to send those: the
      // server recomputes them in the validation deny rule. See
      // withoutProtectedFields.
      const payload: any = Meteor.isClient
        ? this.withoutProtectedFields(parsed as Record<string, any>)
        : parsed;
      return (await this.collection.insertAsync(
        payload,
      )) as z.output<IdSchema>;
    } catch (e) {
      formatValidationError(e);
      throw e;
    }
  }

  // As a note, we don't accept full documents as modifiers because our
  // transform functions don't make sense (e.g. we won't accept a `createdAt`
  // timestamp, but we expect one to be there)
  async updateAsync(
    selector: Selector<z.output<this["schema"]>>,
    modifier: Exclude<
      Mongo.Modifier<z.input<this["schema"]>>,
      z.input<this["schema"]>
    >,
    options: {
      multi?: boolean | undefined;
      upsert?: boolean | undefined;
      arrayFilters?: { [identifier: string]: any }[] | undefined;
      bypassSchema?: boolean | undefined;
    } = {},
  ): Promise<number> {
    await this.ensureValidatorAttached();
    await this.ensureIndexesCreated();
    const { bypassSchema = false, ...mongoOptions } = options;

    // Note that Meteor's update implementation will drop options that it
    // doesn't recognize (including bypassDocumentValidation), so we need to go
    // around it and do some of its work ourselves.
    //
    // However, Meteor tries pretty hard to make sure its ID generation scheme
    // behaves correctly in the presence of upserts, and that's too much work to
    // do ourselves, so ban upserts with bypassSchema. The behavior can be
    // replicated easily enough by trying to insert, and falling back on an
    // update if that fails.
    if (bypassSchema) {
      // bypassSchema is only available on the server
      if (Meteor.isClient) {
        throw new Meteor.Error(
          "not-authorized",
          "bypassSchema option is only available on the server",
        );
      }

      if (options.upsert) {
        throw new Error("Cannot bypass schema validation when upserting");
      }

      try {
        const result = await this.collection
          .rawCollection()
          .updateOne(
            (typeof selector === "object" ? selector : { _id: selector }) as any,
            modifier as any,
            {
              ...mongoOptions,
              bypassDocumentValidation: true,
            } as any,
          );
        return result.modifiedCount;
      } catch (e) {
        formatValidationError(e);
        throw e;
      }
    }

    // On client: Check if user is trying to modify protected fields directly
    if (Meteor.isClient && this.protectedFields.size > 0) {
      const modifiedFields = this.extractModifiedFields(modifier);

      for (const modifiedField of modifiedFields) {
        for (const protectedField of this.protectedFields) {
          if (
            modifiedField === protectedField ||
            modifiedField.startsWith(protectedField + ".") ||
            protectedField.startsWith(modifiedField + ".")
          ) {
            throw new Meteor.Error(
              "untrusted-field-modification",
              `Cannot modify protected field '${protectedField}' from client code`,
              protectedField,
            );
          }
        }
      }
    }

    const parsed: Record<string, any> = await parseMongoModifierAsync(
      this.relaxedSchema,
      modifier,
    );
    try {
      // Only strip on the client -- see the note in insertAsync.
      const payload: any = Meteor.isClient
        ? this.withoutProtectedFieldsInModifier(parsed)
        : parsed;
      // Stripping can empty the modifier out entirely (an update whose only
      // parsed content was a materialized `updatedAt`). Nothing left to write,
      // and Mongo rejects an empty modifier.
      if (Object.keys(payload).length === 0) {
        return 0;
      }
      return await this.collection.updateAsync(selector, payload, mongoOptions);
    } catch (e) {
      formatValidationError(e);
      throw e;
    }
  }

  // See the comments around bypassSchema in updateAsync for why we don't
  // support bypassSchema here
  async upsertAsync(
    selector: Selector<z.output<this["schema"]>>,
    modifier: Exclude<
      Mongo.Modifier<z.output<this["schema"]>>,
      z.output<this["schema"]>
    >,
    options: {
      multi?: boolean | undefined;
    } = {},
  ): Promise<{
    numberAffected?: number | undefined;
    insertedId?: z.output<IdSchema> | undefined;
  }> {
    await this.ensureValidatorAttached();
    await this.ensureIndexesCreated();
    // On client: Check if user is trying to modify protected fields directly
    if (Meteor.isClient && this.protectedFields.size > 0) {
      const modifiedFields = this.extractModifiedFields(modifier);

      for (const modifiedField of modifiedFields) {
        for (const protectedField of this.protectedFields) {
          if (
            modifiedField === protectedField ||
            modifiedField.startsWith(protectedField + ".") ||
            protectedField.startsWith(modifiedField + ".")
          ) {
            throw new Meteor.Error(
              "untrusted-field-modification",
              `Cannot modify protected field '${protectedField}' from client code`,
              protectedField,
            );
          }
        }
      }
    }

    const parsed: Record<string, any> = await parseMongoModifierAsync(
      this.relaxedSchema,
      modifier,
    );
    try {
      // Only strip on the client -- see the note in insertAsync. (Meteor
      // refuses a client-initiated upsert on a collection with allow/deny rules
      // at all, so in practice this path is the client's own simulation.)
      const payload: any = Meteor.isClient
        ? this.withoutProtectedFieldsInModifier(parsed)
        : parsed;
      if (Object.keys(payload).length === 0) {
        return { numberAffected: 0 } as any;
      }
      return (await this.collection.upsertAsync(
        selector,
        payload,
        options,
      )) as any;
    } catch (e) {
      formatValidationError(e);
      throw e;
    }
  }

  async removeAsync(
    selector: Selector<z.output<this["schema"]>>,
  ): Promise<number> {
    await this.ensureValidatorAttached();
    await this.ensureIndexesCreated();
    return this.collection.removeAsync(selector);
  }

  // For now, don't allow transforms on query methods. There's no fundamental
  // reason not to, but I wasn't able to get the types to work

  find<
    S extends Selector<z.output<this["schema"]>>,
    O extends Omit<Mongo.Options<z.output<this["schema"]>>, "transform">,
    F extends FieldsOf<z.output<this["schema"]>> = AllFieldsOf<
      z.output<this["schema"]>
    >
  >(selector?: S, options?: O & { fields?: F }) {
    return this.collection.find(selector ?? {}, options) as Mongo.Cursor<
      ModelResultType<z.output<this["schema"]>, S, F>
    >;
  }

  findOne<
    S extends Selector<z.output<this["schema"]>>,
    O extends Omit<
      Mongo.Options<z.output<this["schema"]>>,
      "limit" | "transform"
    >,
    F extends FieldsOf<z.output<this["schema"]>> = AllFieldsOf<
      z.output<this["schema"]>
    >
  >(selector?: S, options?: O & { fields?: F }) {
    return this.collection.findOne(selector ?? {}, options) as
      | ModelResultType<z.output<this["schema"]>, S, F>
      | undefined;
  }

  async findOneAsync<
    S extends Selector<z.output<this["schema"]>>,
    O extends Omit<
      Mongo.Options<z.output<this["schema"]>>,
      "limit" | "transform"
    >,
    F extends FieldsOf<z.output<this["schema"]>> = AllFieldsOf<
      z.output<this["schema"]>
    >
  >(selector?: S, options?: O & { fields?: F }) {
    return this.collection.findOneAsync(selector ?? {}, options) as Promise<
      ModelResultType<z.output<this["schema"]>, S, F> | undefined
    >;
  }

  /**
   * Declare an index on the model. On the server the index is created
   * immediately (createIndexAsync is idempotent); write methods await any
   * pending creations so unique constraints are in force before the first
   * write. On the client this only records the specification.
   *
   * Failures are logged once, with the index name and the collection, and
   * recorded on `model.indexErrors`.
   *
   * When MongoDB refuses to redefine an index that already exists, what the
   * existing index enforces decides what happens next. If it matches on every
   * constraint-bearing option (`unique`, `sparse`, `partialFilterExpression`,
   * `expireAfterSeconds`), the difference is cosmetic -- a name, say -- so the
   * conflict is logged and writes continue. If any of them differs, the index
   * the caller declared is NOT in force: a `unique` declaration landing on a
   * non-unique index would mean the constraint is silently unenforced forever,
   * which is worse than a loud failure, so writes keep rejecting with the
   * `dropIndex()` remedy in the message. Every other creation failure (a
   * unique index that can't be built over existing duplicates, say) fails
   * closed the same way.
   */
  addIndex(specification: IndexSpecification, options: IndexOptions = {}) {
    const normalizedIndex = normalizeIndexSpecification(specification);
    const normalizedOptions = normalizeIndexOptions(options);
    const stringified = JSON.stringify([normalizedIndex, normalizedOptions]);
    this.indexes.push({
      index: normalizedIndex,
      options: normalizedOptions,
      stringified,
    });

    if (Meteor.isServer) {
      const indexName = options.name ?? defaultIndexName(normalizedIndex);
      const creation = this.collection
        .createIndexAsync(
          Object.fromEntries(normalizedIndex),
          Object.fromEntries(normalizedOptions),
        )
        .catch(async (e: any) => {
          const detail = e?.message ?? String(e);
          const conflict = isIndexConflictError(e);
          // A conflict is only harmless if the index already in place enforces
          // what was asked for; anything else leaves the declaration unapplied
          const comparison = conflict
            ? await this.existingIndexEnforces(normalizedIndex, options, indexName)
            : { enforces: false };
          // The remedy has to name the index that actually exists -- the
          // cosmetic case is precisely "same keys under a different name", and
          // dropIndex() on the name we asked for would fail with "index not
          // found"
          const staleName = comparison.existingName ?? indexName;
          const error = new Error(
            comparison.enforces
              ? `typed:model: index "${indexName}" on collection "${this.name}" ` +
                `already exists as "${staleName}", but it enforces the same ` +
                "constraints, so MongoDB's refusal to redefine it is harmless " +
                "and writes will continue. To silence this, drop the existing " +
                "index and restart:\n" +
                `    db.${this.name}.dropIndex("${staleName}")\n` +
                `Original error: ${detail}`
              : conflict
              ? `typed:model: index "${indexName}" on collection "${this.name}" ` +
                `already exists as "${staleName}" with DIFFERENT constraints ` +
                "(unique, sparse, partialFilterExpression or " +
                "expireAfterSeconds), so MongoDB refused to redefine it and " +
                "the index you declared is NOT in force. Writes will keep " +
                "failing until you drop the stale index and restart:\n" +
                `    db.${this.name}.dropIndex("${staleName}")\n` +
                `Original error: ${detail}`
              : `typed:model: failed to create index "${indexName}" on ` +
                `collection "${this.name}": ${detail}`,
          );
          this.indexErrors.push(error);
          // Surface it once, here, rather than only on whichever write happens
          // to run first
          console.error(error.message);
          if (comparison.enforces) {
            return;
          }
          // Re-raised by ensureIndexesCreated() on every write
          throw error;
        });
      // A bare rejection would otherwise crash the process before any write
      // gets to await it
      creation.catch(() => { /* surfaced via ensureIndexesCreated() */ });
      this.indexCreations.push(creation);
    }
  }

  /**
   * Whether the index MongoDB already has enforces what addIndex() asked for,
   * and what that index is called. Only the constraint-bearing options are
   * compared: a name or key-order difference changes nothing about what is
   * enforced, while a differing
   * `unique`/`sparse`/`partialFilterExpression`/`expireAfterSeconds` means the
   * declared index is not in force. Anything that prevents the comparison
   * (no such collection, no raw driver) answers "no", so the caller fails
   * closed.
   *
   * `existingName` is reported whenever a comparable index was found, even
   * when it does not enforce the same constraints — it is the name the
   * dropIndex() remedy has to quote.
   */
  private async existingIndexEnforces(
    index: NormalizedIndexSpecification,
    options: IndexOptions,
    indexName: string,
  ): Promise<{ enforces: boolean; existingName?: string }> {
    let existingIndexes: any[];
    try {
      existingIndexes = await this.collection.rawCollection().indexes();
    } catch (e) {
      return { enforces: false };
    }

    const keyPattern = JSON.stringify(Object.fromEntries(index));
    const existing =
      existingIndexes.find((candidate) => candidate?.name === indexName) ??
      existingIndexes.find(
        (candidate) => JSON.stringify(candidate?.key) === keyPattern,
      );
    // Same name but different keys: whatever is there, it isn't this index
    if (!existing || JSON.stringify(existing.key) !== keyPattern) {
      return { enforces: false };
    }

    const enforces = ConstraintIndexOptions.every(
      (option) =>
        normalizeIndexOptionValue((options as Record<string, unknown>)[option]) ===
        normalizeIndexOptionValue(existing[option]),
    );
    return { enforces, existingName: existing.name };
  }

  /**
   * Ensure declared indexes exist before performing write operations —
   * the same race-avoidance pattern as ensureValidatorAttached().
   */
  private async ensureIndexesCreated(): Promise<void> {
    await Promise.all(this.indexCreations);
  }

  /**
   * Set allow rules for client-side operations
   * At least one allow rule must return true for an operation to succeed (unless in insecure mode)
   * @param rules - Object containing insert, update, and/or remove callback functions
   */
  allow(rules: AllowRules<z.output<this["schema"]>>): void {
    this.allowRules.push(rules);
    this.collection.allow(rules as any);
  }

  /**
   * Set deny rules for client-side operations
   * If any deny rule returns true, the operation is rejected
   * @param rules - Object containing insert, update, and/or remove callback functions
   */
  deny(rules: DenyRules<z.output<this["schema"]>>): void {
    this.denyRules.push(rules);
    this.collection.deny(rules as any);
  }
}

export type ModelType<M extends Model<any, any>> = z.output<M["schema"]>;

export { Model };

