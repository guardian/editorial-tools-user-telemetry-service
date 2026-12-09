import { handler } from "../index";
import { s3, kinesis } from "../../lib/aws";
import { TextDecoder } from "util";

describe("redrive from S3 lambda", () => {
  afterEach(() => jest.restoreAllMocks());

  const event = (id: string, tags?: Record<string, string>) => ({
    app: "example-app",
    stage: "PROD",
    type: "USER_ACTION_1",
    value: 1,
    eventTime: "2020-09-03T07:51:27.669Z",
    tags: { id, ...tags },
  });

  const files: Record<string, string> = {
    "data/first": [event("too-big", { big: "x".repeat(1024 * 1024) }), event("ok-1")].map((e) => JSON.stringify(e)).join("\n") + "\n",
    "data/second": JSON.stringify(event("ok-2")) + "\n",
  };

  it("skips an oversized event and carries on to the next page of files", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const listObjects = jest
      .spyOn(s3, "listObjects")
      .mockImplementationOnce(async () => ({ Contents: [{ Key: "data/first" }], IsTruncated: true, NextMarker: "data/first" }) as any)
      .mockImplementationOnce(async () => ({ Contents: [{ Key: "data/second" }], IsTruncated: false }) as any);
    jest.spyOn(s3, "getObject").mockImplementation(async (params: any) => ({
      Body: { transformToString: async () => files[params.Key] },
    }) as any);
    jest.spyOn(kinesis, "describeStream").mockImplementation(async () => ({ StreamDescription: { StreamStatus: "ACTIVE" } }) as any);
    jest.spyOn(kinesis, "listShards").mockImplementation(async () => ({ Shards: [{}] }) as any);
    jest.spyOn(kinesis, "updateShardCount").mockImplementation(async () => ({}) as any);
    const putRecords = jest.spyOn(kinesis, "putRecords").mockImplementation(async () => ({ Records: [{}] }) as any);

    const result = await handler({});

    expect(result).toBe("SCALING_DOWN_KINESIS");
    expect(listObjects).toHaveBeenNthCalledWith(2, expect.objectContaining({ Marker: "data/first" }));
    const sentTagIds = putRecords.mock.calls.flatMap(([input]: any) =>
      input.Records.map((r: any) => JSON.parse(new TextDecoder().decode(r.Data))._tags.id)
    );
    expect(sentTagIds).toEqual(["ok-1", "ok-2"]);
  });
});
