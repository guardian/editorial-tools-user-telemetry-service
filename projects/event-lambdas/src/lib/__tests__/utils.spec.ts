import { IUserTelemetryEvent } from "../../../../definitions/IUserTelemetryEvent";
import {
  convertEventsToNDJSON,
  convertNDJSONToEvents,
  putEventsIntoS3Bucket,
  determineStageFromHostname,
  eventApiLimits,
  validateEventApiLimits,
  mapWithConcurrency,
  putEventsToKinesisStream,
} from "../util";
import { events, eventsAsNDJSON } from "../../__tests__/fixtures";
import MockDate from "mockdate";
import { s3, kinesis } from "../../lib/aws";
import { telemetryBucketName } from "../../lib/constants";
import { TextDecoder } from "util";

jest.mock("uuid", () => ({
  v4: () => "mock-uuid",
}));

describe("utils", () => {
  describe("determineStageFromHostname", () => {
    it("returns undefined for empty hostname", () => {
      expect(determineStageFromHostname("")).toBeUndefined();
    });

    it("returns undefined for non-Guardian hostnames", () => {
      expect(determineStageFromHostname("example.com")).toBeUndefined();
      expect(determineStageFromHostname("invalid-domain.co.uk")).toBeUndefined();
      expect(determineStageFromHostname("something.gutools.com")).toBeUndefined();
    });

    it("returns PROD for .gutools.co.uk domains", () => {
      expect(determineStageFromHostname("workflow.gutools.co.uk")).toBe("PROD");
      expect(determineStageFromHostname("media-service.gutools.co.uk")).toBe("PROD");
      expect(determineStageFromHostname("user-telemetry.gutools.co.uk")).toBe("PROD");
    });

    it("returns CODE for .code.dev-gutools.co.uk domains", () => {
      expect(determineStageFromHostname("workflow.code.dev-gutools.co.uk")).toBe("CODE");
      expect(determineStageFromHostname("grid.code.dev-gutools.co.uk")).toBe("CODE");
      expect(determineStageFromHostname("user-telemetry.code.dev-gutools.co.uk")).toBe("CODE");
    });

    it("returns TEST for .test.dev-gutools.co.uk domains", () => {
      expect(determineStageFromHostname("workflow.test.dev-gutools.co.uk")).toBe("TEST");
      expect(determineStageFromHostname("grid.test.dev-gutools.co.uk")).toBe("TEST");
      expect(determineStageFromHostname("user-telemetry.test.dev-gutools.co.uk")).toBe("TEST");
    });

    it("returns LOCAL for .local.dev-gutools.co.uk domains", () => {
      expect(determineStageFromHostname("workflow.local.dev-gutools.co.uk")).toBe("LOCAL");
      expect(determineStageFromHostname("composer.local.dev-gutools.co.uk")).toBe("LOCAL");
      expect(determineStageFromHostname("user-telemetry.local.dev-gutools.co.uk")).toBe("LOCAL");
    });
  });

  describe("NDJSON conversion", () => {
    describe("convertEventsToNDJSON", () => {
      it("should convert an array of event data to a single NDJSON string", () => {
        expect(convertEventsToNDJSON(events)).toBe(eventsAsNDJSON);
      });
    });
    describe("convertNDJS", () => {
      it("should convert an NDJSON string to an array of event data", () => {
        expect(convertNDJSONToEvents(eventsAsNDJSON)).toEqual(events);
      });
    });
  });

  describe("putEventsIntoS3Bucket", () => {
    const constantDate = "Tue, 16 May 2023 10:36:38 GMT";

    const testCases = [
      {
        appEvents: [
          {
            app: "app-1",
            stage: "CODE",
            type: "USER_ACTION_1",
            value: 1,
            eventTime: "2020-09-03T07:51:27.669Z",
          },
          {
            app: "app-1",
            stage: "CODE",
            type: "USER_ACTION_1",
            value: 2,
            eventTime: "2020-09-03T07:51:27.669Z",
          },
        ],
        expectedLocation:
          "data/app-1/CODE/USER_ACTION_1/2023-05-16/2023-05-16T10:36:38.000Z-mock-uuid",
      },
      {
        appEvents: [
          {
            app: "app-2",
            stage: "PROD",
            type: "USER_ACTION_2",
            value: 1,
            eventTime: "2020-09-03T07:51:27.669Z",
          },
        ],
        expectedLocation:
          "data/app-2/PROD/USER_ACTION_2/2023-05-16/2023-05-16T10:36:38.000Z-mock-uuid",
      },
      {
        appEvents: [
          {
            app: "",
            stage: "",
            type: "",
            value: 1,
            eventTime: "2020-09-03T07:51:27.669Z",
          },
        ],
        expectedLocation:
          "data/UNDEFINED/UNDEFINED/UNDEFINED/2023-05-16/2023-05-16T10:36:38.000Z-mock-uuid",
      },
    ];

    beforeAll(() => {
      MockDate.set(constantDate);
    });

    const listDataObjects = async () => {
      const dataListing = await s3.listObjects({Bucket: telemetryBucketName, Prefix: 'data'});
      return (dataListing.Contents ?? []).map(({Key}) => Key as string)
    }

    beforeEach(async () => {
      // Clear S3 objects
      const dataObjects = await listDataObjects();

      await Promise.all(dataObjects.map(async (objectLocation) => {
        await s3.deleteObject({
          Bucket: telemetryBucketName,
          Key: objectLocation,
        });
      }))
    });

    it("writes the expected data to the expected locations", async () => {
      const testExpectations: {
        events: IUserTelemetryEvent[];
        locations: {
          expectedLocation: string;
          expectedContents: string;
        }[];
      } = testCases.reduce(
        (acc, { appEvents, expectedLocation }) => {
          const expectedContents = convertEventsToNDJSON(appEvents);

          return {
            events: acc.events.concat(appEvents),
            locations: acc.locations.concat([
              { expectedLocation, expectedContents },
            ]),
          };
        },
        {
          events: [] as IUserTelemetryEvent[],
          locations: [] as {
            expectedLocation: string;
            expectedContents: string;
          }[],
        }
      );

      const locationsWritten = await putEventsIntoS3Bucket(testExpectations.events);
      const expectedLocations = testExpectations.locations.map((l) => l.expectedLocation);

      // Check the function returns the expected paths
      expect(locationsWritten).toEqual(expectedLocations);

      // Check the locations stated exist and have the expected data
      await Promise.all(testExpectations.locations.map(async ({expectedLocation, expectedContents}) => {
        const writtenFile = await s3
        .getObject({
          Bucket: telemetryBucketName,
          Key: expectedLocation,
        });
        const actualFileContents = await writtenFile.Body?.transformToString();
        expect(actualFileContents).toBe(expectedContents);
      }));

      // Check we have only the expected files
      const dataObjects = await listDataObjects();
      expect(dataObjects.sort()).toEqual(expectedLocations.sort());
    });

    afterAll(() => {
      MockDate.reset();
    });
  });

  describe("validateEventApiLimits", () => {
    const event: IUserTelemetryEvent = {
      app: "app-1",
      stage: "PROD",
      type: "USER_ACTION_1",
      value: 1,
      eventTime: "2020-09-03T07:51:27.669Z",
    };

    it("accepts a full batch of events from a single partition", () => {
      const batch = Array.from({ length: eventApiLimits.maxEventsPerRequest }, () => event);
      expect(validateEventApiLimits(batch)).toEqual([]);
    });

    it("rejects too many events", () => {
      const batch = Array.from({ length: eventApiLimits.maxEventsPerRequest + 1 }, () => event);
      expect(validateEventApiLimits(batch)).toHaveLength(1);
    });

    it("rejects too many distinct partitions", () => {
      const batch = Array.from(
        { length: eventApiLimits.maxDistinctPartitionsPerRequest + 1 },
        (_, i) => ({ ...event, app: `app-${i}` })
      );
      expect(validateEventApiLimits(batch)).toEqual([
        expect.stringContaining("distinct app/stage/type"),
      ]);
    });

    it("rejects events that would be too large to forward", () => {
      const batch = [{ ...event, tags: { big: "x".repeat(eventApiLimits.maxEventSizeInBytes) } }];
      expect(validateEventApiLimits(batch)).toEqual([expect.stringContaining("bytes")]);
    });
  });

  describe("mapWithConcurrency", () => {
    it("never runs more than the given number of tasks at once, and preserves order", async () => {
      let running = 0;
      let maxRunning = 0;
      const results = await mapWithConcurrency(Array.from({ length: 25 }, (_, i) => i), 3, async (i) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
        return i * 2;
      });
      expect(maxRunning).toBe(3);
      expect(results).toEqual(Array.from({ length: 25 }, (_, i) => i * 2));
    });
  });

  describe("putEventsToKinesisStream", () => {
    const eventWithId = (id: string, tags?: IUserTelemetryEvent["tags"]) => ({
      id,
      app: "app-1",
      stage: "PROD",
      type: "USER_ACTION_1",
      value: 1,
      eventTime: "2020-09-03T07:51:27.669Z",
      tags,
    });
    const idsIn = (input: any) =>
      input.Records.map((r: any) => JSON.parse(new TextDecoder().decode(r.Data)).id);

    afterEach(() => jest.restoreAllMocks());

    it("retries only the records that failed", async () => {
      const putRecords = jest
        .spyOn(kinesis, "putRecords")
        .mockImplementationOnce(async () => ({
          Records: [{ SequenceNumber: "1" }, { ErrorCode: "ProvisionedThroughputExceededException" }, { SequenceNumber: "3" }],
        }) as any)
        .mockImplementationOnce(async () => ({ Records: [{ SequenceNumber: "4" }] }) as any);

      await putEventsToKinesisStream([eventWithId("a"), eventWithId("b"), eventWithId("c")], { retryBaseDelayMillis: 0 });

      expect(putRecords).toHaveBeenCalledTimes(2);
      expect(idsIn(putRecords.mock.calls[0][0])).toEqual(["a", "b", "c"]);
      expect(idsIn(putRecords.mock.calls[1][0])).toEqual(["b"]);
    });

    it("throws when records still fail after all attempts", async () => {
      const putRecords = jest
        .spyOn(kinesis, "putRecords")
        .mockImplementation(async () => ({ Records: [{ ErrorCode: "InternalFailure" }] }) as any);

      await expect(
        putEventsToKinesisStream([eventWithId("a")], { maxAttempts: 3, retryBaseDelayMillis: 0 })
      ).rejects.toThrow("after 3 attempts");
      expect(putRecords).toHaveBeenCalledTimes(3);
    });

    it("skips records over the Kinesis size limit and forwards the rest", async () => {
      const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
      const putRecords = jest
        .spyOn(kinesis, "putRecords")
        .mockImplementation(async () => ({ Records: [{ SequenceNumber: "1" }] }) as any);

      await putEventsToKinesisStream([
        eventWithId("too-big", { big: "x".repeat(1024 * 1024) }),
        eventWithId("ok"),
      ]);

      expect(putRecords).toHaveBeenCalledTimes(1);
      expect(idsIn(putRecords.mock.calls[0][0])).toEqual(["ok"]);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(JSON.parse(consoleError.mock.calls[0][0])).toEqual({
        kind: "kinesis-record-skipped",
        id: "too-big",
        bytes: expect.any(Number),
        limitBytes: 1024 * 1024,
      });
    });
  });
});
