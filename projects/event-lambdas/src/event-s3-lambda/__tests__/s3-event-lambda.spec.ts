import { S3Event } from "aws-lambda";
import { handler } from "../index";
import {
  getApiGatewayEventForPutEvent,
  eventsAsNDJSON,
  eventsAfterKinesisTransforms,
} from "../../__tests__/fixtures";

import { s3, kinesis } from "../../lib/aws";
import { telemetryBucketName } from "../../lib/constants";
import { createErrorResponse } from "../../lib/response";
import {
  putEventsIntoS3Bucket,
  getEventsFromKinesisStream,
} from "../../lib/util";
import { TextDecoder } from "util";

jest.mock("uuid", () => ({
  v4: () => "mock-uuid",
}));

describe("s3 event handler", () => {
  const _Date = Date;
  const constantDate = new Date("2020-09-03T17:34:37.839Z");

  beforeAll(async () => {
    try {
      await s3.listObjects({ Bucket: telemetryBucketName });
    } catch (e: any) {
      throw new Error(
        `Error with localstack – the tests require localstack to be running with an S3 bucket named '${telemetryBucketName}' available. Is localstack running? The error was: ${e.message}`
      );
    }

    // @ts-ignore
    global.Date = class extends Date {
      constructor() {
        super();
        return constantDate;
      }
    };
  });

  afterAll(() => {
    global.Date = _Date;
  });

  it("should read s3 files from the given event, and reject them if they're malformed", async () => {
    const keys = await putEventsIntoS3Bucket(
      [{ object: "is-invalid" }] as any,
      "example-key"
    );

    const event = getApiGatewayEventForPutEvent(telemetryBucketName, keys[0]);
    const lambdaResponse = await handler(event);

    const expectedResponse = JSON.stringify(
      createErrorResponse(`Invalid data in file with key ${keys[0]}`, [
        {
          keyword: "required",
          dataPath: "[0]",
          schemaPath: "#/definitions/IUserTelemetryEvent/required",
          params: { missingProperty: "app" },
          message: "should have required property 'app'",
        },
      ])
    );
    expect(lambdaResponse.statusCode).toBe(400);
    expect(lambdaResponse.body).toEqual(expectedResponse);
  });

  it("should read s3 files from the given event, and write them to kinesis, one record per event", async () => {
    const Key = "example-key";
    const s3Params = {
      Bucket: telemetryBucketName,
      Key,
      Body: eventsAsNDJSON,
    };

    await s3.putObject(s3Params);
    const event = getApiGatewayEventForPutEvent(telemetryBucketName, Key);
    await handler(event);

    // The written data should be available on the stream as the last two records in JSON
    const result = await getEventsFromKinesisStream();
    const dataFromStream = result.Records?.slice(result.Records.length - 2).map(
      (record) => JSON.parse(new TextDecoder().decode(record.Data) || '')
    );

    expect(dataFromStream).toEqual(eventsAfterKinesisTransforms);
  });

  describe("without AWS", () => {
    let putRecords: jest.SpyInstance;
    beforeEach(() => {
      jest.spyOn(s3, "getObject").mockImplementation(async () => ({
        Body: { transformToString: async () => eventsAsNDJSON },
      }) as any);
    });
    afterEach(() => jest.restoreAllMocks());

    const eventForKeys = (...keys: string[]): S3Event => {
      const template = getApiGatewayEventForPutEvent(telemetryBucketName, "unused").Records[0];
      return {
        Records: keys.map((key) => ({ ...template, s3: { ...template.s3, object: { ...template.s3.object, key } } })),
      };
    };

    it("should return 201 when every record is written to Kinesis", async () => {
      putRecords = jest.spyOn(kinesis, "putRecords").mockImplementation(async () => ({ Records: [{}, {}] }) as any);

      const lambdaResponse = await handler(eventForKeys("example-key"));

      expect(lambdaResponse.statusCode).toBe(201);
      expect(putRecords).toHaveBeenCalledTimes(1);
    });

    it("should reject when Kinesis keeps failing records, so the invocation is retried", async () => {
      putRecords = jest
        .spyOn(kinesis, "putRecords")
        .mockImplementation(async () => ({ Records: [{ ErrorCode: "ProvisionedThroughputExceededException" }, {}] }) as any);

      await expect(handler(eventForKeys("example-key"))).rejects.toThrow("Failed to write");
    });

    it("should process every record in a batched notification", async () => {
      putRecords = jest.spyOn(kinesis, "putRecords").mockImplementation(async () => ({ Records: [{}, {}] }) as any);

      const lambdaResponse = await handler(eventForKeys("first-key", "second-key"));

      expect(lambdaResponse.statusCode).toBe(201);
      expect(lambdaResponse.body).toContain("Written 4 events");
      expect(s3.getObject).toHaveBeenCalledWith(expect.objectContaining({ Key: "first-key" }));
      expect(s3.getObject).toHaveBeenCalledWith(expect.objectContaining({ Key: "second-key" }));
      expect(putRecords).toHaveBeenCalledTimes(2);
    });
  });
});
