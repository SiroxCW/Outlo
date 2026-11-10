import { describe, expect, it } from 'vitest';
import { GraphClient, GraphError, OfflineError, SignInNeededError, type Fetch } from './client';

const ok = (body: unknown = { ok: true }) => new Response(JSON.stringify(body), { status: 200 });
const fail = (status: number, headers: Record<string, string> = {}, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers });

function setup(answers: (Response | Error | (() => Promise<Response>))[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const waits: number[] = [];
  const tokens: boolean[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    const answer = answers.shift() ?? ok();
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  };
  const client = new GraphClient({
    fetch,
    getToken: async (force) => {
      tokens.push(force);
      return force ? 'new-token' : 'token';
    },
    sleep: async (ms) => void waits.push(ms),
  });
  return { client, calls, waits, tokens };
}
const headers = (call: { init: RequestInit }) => call.init.headers as Record<string, string>;

describe('GraphClient', () => {
  it('signs the request and asks for immutable IDs', async () => {
    const { client, calls } = setup([ok({ value: 1 })]);
    expect(await client.request('/me/mailFolders', { maxPageSize: 50 })).toEqual({ value: 1 });
    expect(calls[0]!.url).toBe('https://graph.microsoft.com/v1.0/me/mailFolders');
    expect(headers(calls[0]!).Authorization).toBe('Bearer token');
    expect(headers(calls[0]!).Prefer).toBe('IdType="ImmutableId", odata.maxpagesize=50');
  });

  it('uses a complete address from an earlier answer as it is', async () => {
    const { client, calls } = setup([]);
    await client.request('https://graph.microsoft.com/v1.0/me/x?$skiptoken=abc');
    expect(calls[0]!.url).toBe('https://graph.microsoft.com/v1.0/me/x?$skiptoken=abc');
  });

  it('never sends the token to another server', async () => {
    const { client, calls, tokens } = setup([]);
    for (const address of [
      'https://graph.microsoft.com.evil.example/v1.0/me',
      'https://evil.example/?https://graph.microsoft.com/',
      'http://graph.microsoft.com/v1.0/me',
      'me/messages',
    ]) {
      await expect(client.request(address)).rejects.toMatchObject({ code: 'ForeignAddress' });
    }
    expect(calls).toEqual([]);
    expect(tokens).toEqual([]);
  });

  it('deletes with DELETE and takes the empty answer', async () => {
    const { client, calls } = setup([new Response(null, { status: 204 })]);
    await client.request('/me/messages/m/attachments/a', { method: 'DELETE' });
    expect(calls[0]!.init.method).toBe('DELETE');
  });

  it('uploads a part of a file without the token, and says where the next part starts', async () => {
    const { client, calls, tokens } = setup([ok({ nextExpectedRanges: ['4-9'] })]);
    const url = 'https://outlook.office.com/api/upload/session?authtoken=x';
    expect(await client.uploadPart(url, new Uint8Array([1, 2, 3, 4]), 0, 10)).toEqual({
      next: 4,
      location: null,
    });
    expect(calls[0]!.init.method).toBe('PUT');
    expect(headers(calls[0]!)).toEqual({
      'Content-Type': 'application/octet-stream',
      'Content-Range': 'bytes 0-3/10',
    });
    expect(tokens).toEqual([]);
  });

  it('brings the address of the new attachment with the last part', async () => {
    const location =
      "https://outlook.office.com/api/v2.0/Users('me')/Messages('m')/Attachments('x')";
    const { client } = setup([
      new Response(null, { status: 201, headers: { Location: location } }),
    ]);
    const url = 'https://outlook.office.com/api/upload/session';
    expect(await client.uploadPart(url, new Uint8Array([1, 2]), 8, 10)).toEqual({
      next: null,
      location,
    });
  });

  it('uploads only to a secure address, and a refused upload does not ask to sign in again', async () => {
    const { client, calls } = setup([fail(401), fail(401)]);
    await expect(
      client.uploadPart('http://outlook.office.com/upload', new Uint8Array([1]), 0, 1),
    ).rejects.toMatchObject({ code: 'ForeignAddress' });
    expect(calls).toEqual([]);
    const refused = client.uploadPart('https://outlook.office.com/up', new Uint8Array([1]), 0, 1);
    await expect(refused).rejects.toBeInstanceOf(GraphError);
    await expect(refused).rejects.not.toBeInstanceOf(SignInNeededError);
    await expect(refused).rejects.toMatchObject({ status: 401 });
  });

  it('sends a body as JSON', async () => {
    const { client, calls } = setup([]);
    await client.request('/$batch', { method: 'POST', body: { requests: [] } });
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.body).toBe('{"requests":[]}');
    expect(headers(calls[0]!)['Content-Type']).toBe('application/json');
  });

  it('waits as long as the server asks and tries again', async () => {
    const { client, waits, calls } = setup([fail(429, { 'Retry-After': '7' }), fail(503), ok()]);
    await client.request('/me');
    expect(waits).toEqual([7000, 2000]);
    expect(calls).toHaveLength(3);
  });

  it('reads answers without content, as for a message to send', async () => {
    const { client } = setup([
      new Response(null, { status: 202 }),
      new Response(null, { status: 204 }),
    ]);
    expect(await client.request('/me/messages/a/send', { method: 'POST' })).toBeUndefined();
    expect(await client.request('/me/messages/a', { method: 'PATCH', body: {} })).toBeUndefined();
  });

  it('does not repeat a POST after a gateway time-out, which may come after the work was done', async () => {
    const timeout = () => fail(504, {}, { error: { code: 'GatewayTimeout', message: 'Late' } });
    const posted = setup([timeout()]);
    await expect(
      posted.client.request('/me/messages/a/send', { method: 'POST' }),
    ).rejects.toMatchObject({ status: 504 });
    expect(posted.calls).toHaveLength(1);
    const read = setup([timeout(), ok()]);
    await read.client.request('/me');
    expect(read.calls).toHaveLength(2);
  });

  it('never waits longer than five minutes', async () => {
    const { client, waits } = setup([fail(429, { 'Retry-After': '86400' }), ok()]);
    await client.request('/me');
    expect(waits).toEqual([300_000]);
  });

  it('gives up after five attempts', async () => {
    const busy = () => fail(503, {}, { error: { code: 'ServiceUnavailable', message: 'Busy' } });
    const { client, calls } = setup([busy(), busy(), busy(), busy(), busy()]);
    await expect(client.request('/me')).rejects.toMatchObject({ status: 503, message: 'Busy' });
    expect(calls).toHaveLength(5);
  });

  it('does not retry errors that will not go away', async () => {
    const { client, calls } = setup([
      fail(404, {}, { error: { code: 'ErrorItemNotFound', message: 'Not there' } }),
    ]);
    const error = await client.request('/me').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GraphError);
    expect(error).toMatchObject({ status: 404, code: 'ErrorItemNotFound' });
    expect(calls).toHaveLength(1);
  });

  it('gets a new token once when the server rejects the current one', async () => {
    const { client, tokens, calls } = setup([fail(401), ok()]);
    await client.request('/me');
    expect(tokens).toEqual([false, true, false]);
    expect(calls).toHaveLength(2);
  });

  it('reports that a sign-in is needed when the new token is rejected too', async () => {
    const { client } = setup([fail(401), fail(401)]);
    await expect(client.request('/me')).rejects.toBeInstanceOf(SignInNeededError);
  });

  it('reports a missing connection as its own error', async () => {
    const { client } = setup([new TypeError('fetch failed')]);
    await expect(client.request('/me')).rejects.toBeInstanceOf(OfflineError);
  });

  it('runs at most four requests at the same time', async () => {
    let running = 0;
    let most = 0;
    const slow = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return ok();
    };
    const { client } = setup(Array.from({ length: 12 }, () => slow));
    await Promise.all(Array.from({ length: 12 }, () => client.request('/me')));
    expect(most).toBe(4);
  });
});
