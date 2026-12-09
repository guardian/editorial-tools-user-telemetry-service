import { createApp, hmacServiceSubmitter } from "../application";
import chai from "chai";
import chaiHttp from "chai-http";
import MockDate from "mockdate";
import { PandaHmacAuthentication } from "../../lib/panda-hmac";
import {  AuthenticationResult, User} from "@guardian/pan-domain-node";

jest.mock("uuid", () => ({
  v4: () => "mock-uuid",
}));

import { s3 } from "../../lib/aws";
import { telemetryBucketName } from "../../lib/constants";

chai.use(chaiHttp);
chai.should();

describe("Event API lambda", () => {
  const constantDate = "Tue, 16 May 2023 10:36:38 GMT";

  const fakePerson: User = {
    authenticatedIn: ["TOOL_A"],
    authenticatingSystem: "TOOL_A",
    email: "fake.person@guardian.com",
    expires: 0,
    firstName: "fake",
    lastName: "person",
    multifactor: false

  }
  const AuthenticationResult: AuthenticationResult = {
    success: true,
    user: fakePerson,
    shouldRefreshCredentials: false,
  }

  const panDomainAuthentication = {
    verify: (requestCookies: string) =>
      Promise.resolve(AuthenticationResult),
  };

  beforeAll(async () => {
    try {
      await s3.listObjects({ Bucket: telemetryBucketName });
    } catch (e: any) {
      throw new Error(
        `Error with localstack – the tests require localstack to be running with an S3 bucket named '${telemetryBucketName}' available. Is localstack running? The error was: ${e.message}`
      );
    }

    MockDate.set(constantDate);
  });

  afterAll(() => {
    MockDate.reset();
  });

  // Simulates having AWSCURRENT & AWSPREVIOUS versions of a secret
  const pandaHmacAuthentication = new PandaHmacAuthentication(5000, async () => [
    "changeme",
    "updated",
  ]);

  const testApp = createApp({
    pandaHmacAuthentication,
    panDomainAuthentication,
  });

  describe("/healthcheck", () => {
    it("should return 200 from healthcheck", () => {
      chai
        .request(testApp)
        .get("/healthcheck")
        .then((res) => {
          expect(res.status).toBe(200);
        });
    });
  });

  describe("/event", () => {
    it("should not accept an empty request", () => {
      const response = {
        data: [
          {
            dataPath: "",
            keyword: "type",
            message: "should be array",
            params: { type: "array" },
            schemaPath: "#/type",
          },
        ],
        message: "Incorrect event format",
        status: "error",
      };

      return chai
        .request(testApp)
        .post("/event")
        .set("Cookie", "some_value")
        .then((res) => {
          expect(res.status).toBe(400);
          expect(res.body).toEqual(response);
        });
    });

    it("should not accept a malformed request", () => {
      const request = [
        {
          app: "example-app",
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
          eventTime: "this-is-not-a-datetime",
        },
      ];

      const response = {
        data: [
          {
            dataPath: "[0].eventTime",
            keyword: "format",
            message: 'should match format "date-time"',
            params: {
              format: "date-time",
            },
            schemaPath:
              "#/definitions/IUserTelemetryEvent/properties/eventTime/format",
          },
        ],
        message: "Incorrect event format",
        status: "error",
      };

      return chai
        .request(testApp)
        .post("/event")
        .set("Cookie", "some_value")
        .send(request)
        .then((res) => {
          expect(res.status).toBe(400);
          expect(res.body).toEqual(response);
        });
    });

    it("should not accept a request with a missing value", () => {
      const request = [
        {
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
        },
      ];

      const response = {
        data: [
          {
            dataPath: "[0]",
            keyword: "required",
            message: "should have required property 'app'",
            params: {
              missingProperty: "app",
            },
            schemaPath: "#/definitions/IUserTelemetryEvent/required",
          },
        ],
        message: "Incorrect event format",
        status: "error",
      };

      return chai
        .request(testApp)
        .post("/event")
        .set("Cookie", "some_value")
        .send(request)
        .then((res) => {
          expect(res.status).toBe(400);
          expect(res.body).toEqual(response);
        });
    });

    it("should accept a valid request", () => {
      const request = [
        {
          app: "example-app",
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
          eventTime: "2020-09-04T10:37:24.480Z",
        },
      ];

      return chai
        .request(testApp)
        .post("/event")
        .set("Cookie", "some_value")
        .send(request)
        .then((res) => {
          expect(res.status).toBe(201);
        });
    });

    it("should return a 403 with no cookie header set", () => {
      const request = [
        {
          app: "example-app",
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
          eventTime: "2020-09-04T10:37:24.480Z",
        },
      ];

      return chai
        .request(testApp)
        .post("/event")
        .send(request)
        .then((res) => {
          expect(res.status).toBe(403);
        });
    });

    describe("should accept a HMAC authenticated request", () => {
      it("where the secret version is the first available (AWSCURRENT)", () => {
        const request = [
          {
            app: "example-app",
            stage: "PROD",
            type: "USER_ACTION_1",
            value: 1,
            eventTime: "2020-09-04T10:37:24.480Z",
          },
        ];

        // Secret value "changeme" used to generate this token
        return chai
          .request(testApp)
          .post("/event")
          .set(
            "X-Gu-Tools-HMAC-Token",
            "HMAC jKYKl/BNhd/l1Erpps6kL7kQIq3mGgztNQhbHaq0XP8="
          )
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .send(request)
          .then((res) => {
            expect(res.status).toBe(201);
          });
      });

      it("where the secret version is the next available (AWSPREVIOUS)", () => {
        const request = [
          {
            app: "example-app",
            stage: "PROD",
            type: "USER_ACTION_1",
            value: 1,
            eventTime: "2020-09-04T10:37:24.480Z",
          },
        ];

        // Secret value "updated" used to generate this token
        return chai
          .request(testApp)
          .post("/event")
          .set(
            "X-Gu-Tools-HMAC-Token",
            "HMAC m+LeUv0AH9d67Je4dmVXpGKcZ29/6unB9OTqa6WQcfA="
          )
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .send(request)
          .then((res) => {
            expect(res.status).toBe(201);
          });
      });
    });

    it("should return a 403 for an invalid HMAC authenticated request", () => {
      const request = [
        {
          app: "example-app",
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
          eventTime: "2020-09-04T10:37:24.480Z",
        },
      ];

      return chai
        .request(testApp)
        .post("/event")
        .set("X-Gu-Tools-HMAC-Token", "bad-token")
        .set("X-Gu-Tools-HMAC-Date", constantDate)
        .send(request)
        .then((res) => {
          expect(res.status).toBe(403);
        });
    });

    it("should write well-formed requests to S3 as NDJSON, and return the file key for easy retrieval", async () => {
      const request = [
        {
          app: "example-app",
          stage: "PROD",
          type: "USER_ACTION_1",
          value: 1,
          eventTime: "2020-09-03T11:39:42.936Z",
        },
      ];

      const res = await chai
        .request(testApp)
        .post("/event")
        .set("Cookie", "some_value")
        .send(request);

      const expectedResponse = {
        message: "data/example-app/PROD/USER_ACTION_1/2023-05-16/2023-05-16T10:36:38.000Z-mock-uuid",
        status: "ok",
      };

      expect(res.status).toBe(201);
      expect(res.body).toEqual(expectedResponse);

      const params = {
        Bucket: telemetryBucketName,
        Key: res.body.message,
      };
      const writtenFile = await s3.getObject(params);
      const actualFileContents = await writtenFile.Body?.transformToString();

      // We expect the file to contain our request as NDJSON, attributed to the authenticated user
      const expectedFileContents = `${JSON.stringify({
        ...request[0],
        tags: { email: fakePerson.email, submittedBy: fakePerson.email },
      })}\n`;
      expect(actualFileContents).toBe(expectedFileContents);
    });

    describe("without writing to S3", () => {
      let putObject: jest.SpyInstance;
      beforeEach(() => {
        putObject = jest.spyOn(s3, "putObject").mockImplementation(async () => ({}) as any);
      });
      afterEach(() => jest.restoreAllMocks());

      const writtenEvents = () =>
        putObject.mock.calls.flatMap(([params]) =>
          (params.Body as string).trim().split("\n").map((line) => JSON.parse(line))
        );

      const validEvent = {
        app: "example-app",
        stage: "PROD",
        type: "USER_ACTION_1",
        value: 1,
        eventTime: "2020-09-04T10:37:24.480Z",
      };

      it("should reject a batch with too many distinct partitions before writing to S3", async () => {
        const request = Array.from({ length: 60 }, (_, i) => ({ ...validEvent, app: `app-${i}` }));

        const res = await chai.request(testApp).post("/event").set("Cookie", "some_value").send(request);

        expect(res.status).toBe(400);
        expect(putObject).not.toHaveBeenCalled();
      });

      it("should attribute cookie-authenticated events to the verified user, overriding a forged email", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("Cookie", "some_value")
          .send([{ ...validEvent, tags: { email: "victim@guardian.com", submittedBy: "victim@guardian.com", other: "kept" } }]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([
          { ...validEvent, tags: { email: fakePerson.email, submittedBy: fakePerson.email, other: "kept" } },
        ]);
      });

      it("should add the verified email to cookie-authenticated events that have no email tag", async () => {
        const res = await chai.request(testApp).post("/event").set("Cookie", "some_value").send([validEvent]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([
          { ...validEvent, tags: { email: fakePerson.email, submittedBy: fakePerson.email } },
        ]);
      });

      it("should strip case and punctuation variants of identity tags from cookie-authenticated events", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("Cookie", "some_value")
          .send([{ ...validEvent, tags: { Email: "victim@guardian.com", userEmail: "victim@guardian.com", "Submitted-By": "victim", other: "kept" } }]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([
          { ...validEvent, tags: { email: fakePerson.email, submittedBy: fakePerson.email, other: "kept" } },
        ]);
      });

      it("should bind cookie-authenticated GUARDIAN_TOOL_ACCESSED events to the verified user", async () => {
        const toolAccessEvent = { ...validEvent, app: "user-telemetry", type: "GUARDIAN_TOOL_ACCESSED", tags: { app: "composer", path: "/content", USER_EMAIL: "victim@guardian.com" } };
        const res = await chai.request(testApp).post("/event").set("Cookie", "some_value").send([toolAccessEvent]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([
          { ...toolAccessEvent, tags: { app: "composer", path: "/content", email: fakePerson.email, submittedBy: fakePerson.email } },
        ]);
      });

      it("should mark HMAC-authenticated events as submitted by a service, keeping the email it supplies", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("X-Gu-Tools-HMAC-Token", "HMAC jKYKl/BNhd/l1Erpps6kL7kQIq3mGgztNQhbHaq0XP8=")
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .send([{ ...validEvent, tags: { email: "user@guardian.com", submittedBy: "someone-else" } }]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([
          { ...validEvent, tags: { email: "user@guardian.com", submittedBy: hmacServiceSubmitter } },
        ]);
      });

      it("should record the service name when it is covered by the HMAC signature", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("X-Gu-Tools-HMAC-Token", "HMAC TidBFHaWiGkh/9pRDwEtUKQgPAL8Oz5f8xgyTH4ziv8=")
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .set("X-Gu-Tools-Service-Name", "composer")
          .send([validEvent]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([{ ...validEvent, tags: { submittedBy: "service:composer" } }]);
      });

      it("should not trust a service name that is not covered by the HMAC signature", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("X-Gu-Tools-HMAC-Token", "HMAC jKYKl/BNhd/l1Erpps6kL7kQIq3mGgztNQhbHaq0XP8=")
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .set("X-Gu-Tools-Service-Name", "composer")
          .send([validEvent]);

        expect(res.status).toBe(201);
        expect(writtenEvents()).toEqual([{ ...validEvent, tags: { submittedBy: hmacServiceSubmitter } }]);
      });

      it("should reject a malformed service name", async () => {
        const res = await chai
          .request(testApp)
          .post("/event")
          .set("X-Gu-Tools-HMAC-Token", "HMAC jKYKl/BNhd/l1Erpps6kL7kQIq3mGgztNQhbHaq0XP8=")
          .set("X-Gu-Tools-HMAC-Date", constantDate)
          .set("X-Gu-Tools-Service-Name", "not a valid/name")
          .send([validEvent]);

        expect(res.status).toBe(400);
        expect(putObject).not.toHaveBeenCalled();
      });
    });
  });

  describe("/guardian-tool-accessed", () => {
    it("should return a 403 without an auth cookie", () => {
      return chai
          .request(testApp)
          .get("/guardian-tool-accessed")
          .send()
          .then((res) => {
            expect(res.status).toBe(403);
          });
    });

    it("should return a 400 without all the necessary params", () => {
      return chai
          .request(testApp)
          .get("/guardian-tool-accessed")
          .set("Cookie", "some_value")
          .send()
          .then((res) => {
            expect(res.status).toBe(400);
          });
    });

    it("should return a 200 for valid request", () => {
      return chai
          .request(testApp)
          .get("/guardian-tool-accessed?app=TOOL_A&stage=DEV&path=/content")
          .set("Cookie", "some_value")
          .send()
          .then((res) => {
            expect(res.status).toBe(204);
          });
    });
    
    it("should determine stage from hostname when not provided", () => {
      return chai
          .request(testApp)
          .get("/guardian-tool-accessed?app=TOOL_A&path=/content")
          .set("Cookie", "some_value")
          .set("Referer", "https://example.code.dev-gutools.co.uk/path")
          .send()
          .then((res) => {
            expect(res.status).toBe(204);
          });
    });
    
    it("should reject the request if stage can't be determined from either params or referer", () => {
      return chai
          .request(testApp)
          .get("/guardian-tool-accessed?app=TOOL_A&path=/content")
          .set("Cookie", "some_value")
          .send()
          .then((res) => {
            expect(res.status).toBe(400);
          });
    });
  });
});
