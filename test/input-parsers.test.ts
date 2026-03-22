import { describe, expect, it } from "vitest";

import { parseHistoryRequest, parseSendRequest } from "../src/nodes/input-parsers";

describe("parseSendRequest", () => {
  it("uses text payload with a configured default peer", () => {
    const request = parseSendRequest(
      {
        payload: "hello there"
      },
      "393331234567@s.whatsapp.net"
    );

    expect(request).toEqual({
      caption: undefined,
      media: undefined,
      peer: "393331234567@s.whatsapp.net",
      text: "hello there"
    });
  });

  it("builds a media send request from a Buffer payload", () => {
    const request = parseSendRequest({
      payload: Buffer.from("test"),
      whatsapp: {
        caption: "photo",
        fileName: "image.jpg",
        mimeType: "image/jpeg",
        peer: "393331234567@s.whatsapp.net"
      }
    });

    expect(request.peer).toBe("393331234567@s.whatsapp.net");
    expect(request.caption).toBe("photo");
    expect(request.media?.fileName).toBe("image.jpg");
    expect(request.media?.mimeType).toBe("image/jpeg");
    expect(Buffer.isBuffer(request.media?.file)).toBe(true);
  });
});

describe("parseHistoryRequest", () => {
  it("clamps the requested limit and keeps the peer override", () => {
    const request = parseHistoryRequest(
      {
        whatsapp: {
          beforeMessageId: "ABC-123",
          limit: 500,
          peer: "393331234567@s.whatsapp.net"
        }
      },
      {
        includeRaw: false,
        limit: 10,
        unreadOnly: false
      }
    );

    expect(request).toEqual({
      before: "ABC-123",
      includeRaw: false,
      limit: 100,
      peer: "393331234567@s.whatsapp.net",
      unreadOnly: false
    });
  });

  it("accepts an unread-only override from the message", () => {
    const request = parseHistoryRequest(
      {
        unreadOnly: true,
        whatsapp: {
          peer: "393331234567@s.whatsapp.net"
        }
      },
      {
        includeRaw: false,
        limit: 10,
        unreadOnly: false
      }
    );

    expect(request).toEqual({
      before: undefined,
      includeRaw: false,
      limit: 10,
      peer: "393331234567@s.whatsapp.net",
      unreadOnly: true
    });
  });
});
