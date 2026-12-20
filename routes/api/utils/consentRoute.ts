import {Reservation} from './delegatedOperations';
import {assertConsentCaller, assertMainCaller, assertRootSystem} from './genericRequest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('./constants/dev_options');

interface RouteRequest {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  api_header?: {app_id?: string; builtin?: boolean};
}

interface RouteResponse {
  send(body: string): void;
}

interface Claim {
  consume(answer?: unknown): void;
  release(): void;
  reserve?(): Promise<Reservation | null>;
}

interface ConsentRouteOptions {
  subject: string;
  encrypted?: boolean;
  chainKey?: string;
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const sendResult = async (res: RouteResponse, run: () => unknown): Promise<void> => {
  try {
    res.send(JSON.stringify({msg: 'success', result: await run()}));
  } catch (e) {
    res.send(JSON.stringify({msg: 'error', result: messageOf(e)}));
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteHandler = (body: any, req: RouteRequest) => unknown;

export const route = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  url: string,
  run: RouteHandler,
  encrypted = false
): void =>
  api.setPost(
    url,
    (req: RouteRequest, res: RouteResponse) => sendResult(res, () => run(req.body, req)),
    encrypted
  );

export const consentRoute = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  url: string,
  {subject, encrypted = false, chainKey = 'chainTicker'}: ConsentRouteOptions,
  run: RouteHandler
): void =>
  route(
    api,
    url,
    (body, req) => {
      assertConsentCaller(req);
      if (body?.[chainKey] != null) assertRootSystem(body[chainKey], subject);
      return run({...body, [chainKey]: ROOT_SYSTEM_NAME}, req);
    },
    encrypted
  );

export const mainRoute = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  url: string,
  {subject, encrypted = false}: ConsentRouteOptions,
  run: RouteHandler
): void =>
  route(
    api,
    url,
    (body, req) => {
      assertMainCaller(req);
      if (body?.chainTicker != null) assertRootSystem(body.chainTicker, subject);
      return run({...body, chainTicker: ROOT_SYSTEM_NAME}, req);
    },
    encrypted
  );

export const withClaim = async <C extends Claim, T>(
  begin: () => C,
  run: (claim: C) => Promise<T>,
  answerOf: (result: T) => unknown = result => result
): Promise<T> => {
  const claim = begin();
  let reservation: Reservation | null = null;
  let result: T;

  try {
    reservation = (await claim.reserve?.()) ?? null;
    result = await run(claim);
  } catch (e) {
    claim.release();
    await reservation?.release().catch(() => undefined);
    throw e;
  }

  const answer = answerOf(result);
  claim.consume(answer);
  await reservation?.done(answer);
  return result;
};

export const withPartialResults = async <T>(
  run: () => Promise<T>
): Promise<T | {results: unknown[]; partialError: string}> => {
  try {
    return await run();
  } catch (e) {
    const results = (e as {results?: unknown[]})?.results ?? [];
    if (results.length === 0) throw e;

    return {results, partialError: messageOf(e)};
  }
};
