import { describe, expect, it } from "vitest";
import {
	memoryObjectStorage,
	objectStorageConformance,
	testS3ObjectStorage,
	testS3Url,
} from "../src/testing/object-storage.ts";

describe("the in-memory object store", () => {
	objectStorageConformance(memoryObjectStorage);
});

describe.skipIf(!testS3Url)("the S3 object store", () => {
	objectStorageConformance(testS3ObjectStorage);

	it("fails, and does not say that the object is missing, when the bucket does not exist", async () => {
		await expect(testS3ObjectStorage("no-such-bucket").get("one")).rejects.toThrow();
	});
});
