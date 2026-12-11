import { createHmac } from "crypto";
import { getValidSecrets, SecretValue } from "./secrets";

function isHMACValid(
  hmacSecretKey: string,
  date: string,
  path: string,
  requestToken: string,
  serviceName?: string
) {
  const hmac = createHmac("sha256", hmacSecretKey);
  const content = date + "\n" + path + (serviceName === undefined ? "" : "\n" + serviceName);
  hmac.update(content, "utf8");

  const expectedToken = "HMAC " + hmac.digest("base64");
  return expectedToken === requestToken;
}

function isDateValid(
  hmacAllowedDateOffsetInMillis: number,
  requestDate: string
) {
  const parsedDate = Date.parse(requestDate);

  if (Number.isNaN(parsedDate)) {
    return false;
  }

  const currentDate = new Date().getTime();
  const dateDelta = Math.abs(parsedDate - currentDate);

  return dateDelta < hmacAllowedDateOffsetInMillis;
}

export class PandaHmacAuthentication {
  hmacAllowedDateOffsetInMillis: number;
  getHmacSecretKeys: () => Promise<string[]>;

  constructor(hmacAllowedDateOffsetInMillis: number, getHmacSecretKeys: () => Promise<string[]>) {
    this.hmacAllowedDateOffsetInMillis = hmacAllowedDateOffsetInMillis;
    this.getHmacSecretKeys = getHmacSecretKeys;
}
  /**
   * @param serviceName If given, the token must have been signed over `date\npath\nserviceName`,
   * binding the service name to the request. Otherwise the legacy `date\npath` format is expected.
   */
  async verify(requestDate: string, path: string, requestToken: string, serviceName?: string): Promise<boolean> {
    const hmacSecrets = await this.getHmacSecretKeys();
    if (hmacSecrets.length === 0) {
      console.log("Error: no HMAC secret keys available for verification");
      return false;
    }
    return hmacSecrets.some(
      (secretKey) =>
        // Is the date in the header within the allowable range?
        isDateValid(this.hmacAllowedDateOffsetInMillis, requestDate) &&
        // Check the HMAC head
        isHMACValid(secretKey, requestDate, path, requestToken, serviceName)
    );
  }
}
