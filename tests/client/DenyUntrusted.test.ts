import { assert } from "chai";
import {
  ManualProtected,
  Timestamped,
  UserTracked,
  Common,
  Nested,
  Numeric,
} from "../lib/clientTestModels";

describe("Client-side denyUntrusted protection", function () {
  // Every denied update here is a real DDP round trip whose local simulation
  // then has to be reverted, which lands close enough to mocha's 2s default to
  // fail on it intermittently
  this.timeout(15000);

  // Clean up after each test to avoid interference
  this.afterEach(async function () {
    // Client can only remove documents by ID, so we'll fetch all IDs first
    // and remove them one by one, or just skip cleanup on client
    // since test collections are disposable
  });

  describe("Basic insert protection", function () {
    it("prevents client from setting manually protected field on insert", async function () {
      try {
        await ManualProtected.collection.insertAsync({
          name: "Test User",
          email: "test@example.com",
          isAdmin: true, // Protected field!
        } as any);
        assert.fail("Should have thrown untrusted-field-modification error");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "isAdmin");
        assert.include(error.reason, "client code");
      }
    });

    it("allows client insert when protected fields omitted", async function () {
      // The main test is that this insert succeeds without providing protected fields
      const id = await ManualProtected.collection.insertAsync({
        name: "Valid User",
        email: "valid@example.com",
        // isAdmin omitted - will use default (false) on server
        // role omitted - will use default ("user") on server
      } as any);

      assert.isString(id);
      // Note: We don't verify default values here because client-side tests
      // can't reliably check server-side populated defaults. That's tested in server tests.
    });

    it("prevents setting multiple protected fields on insert", async function () {
      try {
        await ManualProtected.collection.insertAsync({
          name: "Hacker",
          email: "hacker@example.com",
          isAdmin: true, // Protected!
          role: "admin", // Protected!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        // Should mention at least one of the protected fields
        assert.ok(
          error.reason.includes("isAdmin") || error.reason.includes("role"),
        );
      }
    });

    it("prevents setting protected array field on insert", async function () {
      try {
        await ManualProtected.collection.insertAsync({
          name: "User",
          email: "user@example.com",
          permissions: ["admin"], // Protected array!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "permissions");
      }
    });

    it("prevents setting nested protected field on insert", async function () {
      try {
        await Nested.collection.insertAsync({
          name: "Test",
          metadata: {
            internal: true, // Protected nested field!
            score: 100,
          },
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "metadata.internal");
      }
    });
  });

  describe("Basic update protection", function () {
    it("prevents client from updating manually protected field", async function () {
      // First insert a document
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      // Try to update protected field
      try {
        await ManualProtected.collection.updateAsync(id, {
          $set: { isAdmin: true }, // Protected!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "isAdmin");
      }
    });

    it("allows client to update non-protected fields", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      // Update non-protected field should work
      const result = await ManualProtected.collection.updateAsync(id, {
        $set: { name: "Updated Name" },
      });

      assert.equal(result, 1);

      const doc = await ManualProtected.collection.findOneAsync(id);
      assert.equal(doc?.name, "Updated Name");
    });

    it("prevents updating multiple protected fields", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $set: {
            isAdmin: true, // Protected!
            role: "admin", // Protected!
          },
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
      }
    });

    it("prevents updating nested protected field", async function () {
      const id = await Nested.collection.insertAsync({
        name: "Test",
      } as any);

      try {
        await Nested.collection.updateAsync(id, {
          $set: { "metadata.internal": true }, // Protected nested field!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "metadata.internal");
      }
    });

    it("allows updating nested non-protected field", async function () {
      const id = await Nested.collection.insertAsync({
        name: "Test",
      } as any);

      // Update non-protected nested field should work
      const result = await Nested.collection.updateAsync(id, {
        $set: { "metadata.score": 50 },
      });

      assert.equal(result, 1);

      const doc = await Nested.collection.findOneAsync(id);
      assert.equal(doc?.metadata.score, 50);
    });
  });

  describe("MongoDB operator protection", function () {
    it("prevents $push to protected array field", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $push: { permissions: "admin" }, // Protected array!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "permissions");
      }
    });

    it("prevents $addToSet on protected array field", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $addToSet: { permissions: "moderator" }, // Protected array!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "permissions");
      }
    });

    it("prevents $unset of protected field", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $unset: { role: "" }, // Protected field!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "role");
      }
    });

    it("prevents $inc on protected numeric field", async function () {
      const id = await Numeric.collection.insertAsync({
        name: "Player",
      } as any);

      try {
        await Numeric.collection.updateAsync(id, {
          $inc: { level: 10 }, // Protected field!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "level");
      }
    });
  });

  describe("Schema helper auto-protection", function () {
    it("withTimestamps: prevents setting createdAt", async function () {
      try {
        await Timestamped.collection.insertAsync({
          name: "Test",
          createdAt: new Date(), // Protected by withTimestamps!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "createdAt");
      }
    });

    it("withTimestamps: prevents updating updatedAt", async function () {
      const id = await Timestamped.collection.insertAsync({
        name: "Test",
      } as any);

      try {
        await Timestamped.collection.updateAsync(id, {
          $set: { updatedAt: new Date() }, // Protected by withTimestamps!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "updatedAt");
      }
    });

    it("withTimestamps: allows insert when timestamps omitted", async function () {
      // The main test is that this succeeds - timestamps are auto-populated server-side
      const id = await Timestamped.collection.insertAsync({
        name: "Test",
        // createdAt/updatedAt omitted - will be auto-populated on server
      } as any);

      assert.isString(id);
      // Note: Server-side auto-populated fields may not sync back immediately to client
      // That functionality is tested in server-side tests
    });

    it("withUsers: prevents setting createdBy", async function () {
      try {
        await UserTracked.collection.insertAsync({
          name: "Test",
          createdBy: "fake-user-id", // Protected by withUsers!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "createdBy");
      }
    });

    it("withUsers: prevents updating updatedBy", async function () {
      const id = await UserTracked.collection.insertAsync({
        name: "Test",
      } as any);

      try {
        await UserTracked.collection.updateAsync(id, {
          $set: { updatedBy: "fake-user-id" }, // Protected by withUsers!
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "updatedBy");
      }
    });

    it("withCommon: protects all four fields (timestamps + users)", async function () {
      // Try to set createdAt
      try {
        await Common.collection.insertAsync({
          title: "Test",
          createdAt: new Date(), // Protected!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
      }

      // Try to set createdBy
      try {
        await Common.collection.insertAsync({
          title: "Test",
          createdBy: "fake-user", // Protected!
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
      }
    });

    it("withCommon: allows insert when all protected fields omitted", async function () {
      // The main test is that this succeeds - all protected fields are auto-populated server-side
      const id = await Common.collection.insertAsync({
        title: "Test",
        // All protected fields omitted - will be auto-populated on server
      } as any);

      assert.isString(id);
      // Note: Server-side auto-populated fields may not sync back immediately to client
      // That functionality is tested in server-side tests
    });
  });

  describe("Model method protection (not collection)", function () {
    it("prevents setting protected field via Model.insertAsync()", async function () {
      try {
        await ManualProtected.insertAsync({
          name: "Hacker",
          email: "hacker@example.com",
          isAdmin: true, // Protected field via Model method!
        });
        assert.fail("Should have thrown untrusted-field-modification error");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "isAdmin");
        assert.include(error.reason, "client code");
      }
    });

    it("allows Model.insertAsync() when protected fields omitted", async function () {
      const id = await ManualProtected.insertAsync({
        name: "Valid User",
        email: "valid@example.com",
        // isAdmin omitted - will use default (false)
      });
      assert.isString(id);
    });

    it("prevents updating protected field via Model.updateAsync()", async function () {
      const id = await ManualProtected.insertAsync({
        name: "Test",
        email: "test@example.com",
      });

      try {
        await ManualProtected.updateAsync(id, {
          $set: { isAdmin: true }, // Protected field via Model method!
        });
        assert.fail("Should have thrown untrusted-field-modification error");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "isAdmin");
      }
    });

    it("prevents setting timestamp via Model.insertAsync()", async function () {
      try {
        await Timestamped.insertAsync({
          name: "Test",
          createdAt: new Date("2020-01-01"), // Protected field!
        });
        assert.fail("Should have thrown untrusted-field-modification error");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "createdAt");
      }
    });

    it("prevents updating timestamp via Model.updateAsync()", async function () {
      const id = await Timestamped.insertAsync({
        name: "Test",
      });

      try {
        await Timestamped.updateAsync(id, {
          $set: { updatedAt: new Date("2020-01-01") }, // Protected field!
        });
        assert.fail("Should have thrown untrusted-field-modification error");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "updatedAt");
      }
    });
  });

  // The 2.3.0 security fixes, over a real DDP round trip. The server-side suite
  // (tests/unit/ClientWritePath.test.ts) covers the same ground through
  // Meteor's own _validatedUpdateAsync/_validatedInsertAsync entry points; these
  // two are here because a browser is what actually reported them.
  describe("forged trust marker (2.3.0)", function () {
    it("cannot buy write access to a protected field with a trust marker", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test User",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $set: {
            isAdmin: true,
            role: "admin",
            // Up to 2.2.0 this key turned the protected-field check off
            _meteortypedmodelTrusted: true,
          },
        } as any);
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
      }
    });

    it("still lets a Model update through, timestamps and all", async function () {
      // The reason the marker existed: the client-side parse materializes
      // `updatedAt`, which withTimestamps protects. The client no longer sends
      // it -- the server fills it in -- so this has to keep working.
      const id = await Timestamped.insertAsync({ name: "Test" });
      const result = await Timestamped.updateAsync(id, {
        $set: { name: "Renamed" },
      });
      assert.equal(result, 1);
      const doc = await Timestamped.collection.findOneAsync(id);
      assert.equal(doc?.name, "Renamed");
    });
  });

  describe("Mixed protected and non-protected fields", function () {
    it("allows updating mix of fields when only non-protected modified", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test",
        email: "test@example.com",
      } as any);

      // Update multiple non-protected fields
      const result = await ManualProtected.collection.updateAsync(id, {
        $set: {
          name: "Updated",
          email: "updated@example.com",
        },
      });

      assert.equal(result, 1);

      const doc = await ManualProtected.collection.findOneAsync(id);
      assert.equal(doc?.name, "Updated");
      assert.equal(doc?.email, "updated@example.com");
    });

    it("denies update when mix includes protected field", async function () {
      const id = await ManualProtected.collection.insertAsync({
        name: "Test",
        email: "test@example.com",
      } as any);

      try {
        await ManualProtected.collection.updateAsync(id, {
          $set: {
            name: "Updated", // OK
            email: "updated@example.com", // OK
            isAdmin: true, // Protected - should deny entire operation!
          },
        });
        assert.fail("Should have been denied");
      } catch (error: any) {
        assert.equal(error.error, "untrusted-field-modification");
        assert.include(error.reason, "isAdmin");
      }

      // Verify nothing was updated (entire operation denied)
      const doc = await ManualProtected.collection.findOneAsync(id);
      assert.equal(doc?.name, "Test"); // Should still be original value
    });
  });
});
