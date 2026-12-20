import {createHash} from 'crypto';

const MAX_OPERATIONS = 100;

const ALREADY_DONE =
  'This request was already carried out in another window. Ask the app for a new request.';
const OTHER_USER =
  'This request was already started with another identity. Ask the app for a new request.';
const TOO_MANY = 'Too many app requests are still open. Try again after some of them expire.';

interface Operation {
  user?: string;
  expiresAt: number;
  steps: Record<string, true>;
  response?: string;
}

type Operations = Record<string, Operation>;

export interface Reservation {
  done(answer: unknown): Promise<void>;
  release(): Promise<void>;
}

const now = (): number => Math.floor(Date.now() / 1000);

const stepID = (step: string): string => createHash('sha256').update(step).digest('hex');

const unexpired = (operations: Operations): Operations =>
  Object.fromEntries(
    Object.entries(operations).filter(([, operation]) => operation.expiresAt > now())
  );

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const delegatedOperationsOf = (api: any) => {
  let queue: Promise<unknown> = Promise.resolve();

  const modify = <T>(change: (operations: Operations) => {operations: Operations; result: T}) => {
    const next = queue.then(async () => {
      const stored = ((await api.loadDelegatedOperations()) ?? {}) as Operations;
      const {operations, result} = change(unexpired(stored));
      if (JSON.stringify(operations) !== JSON.stringify(stored)) {
        await api.saveDelegatedOperations(operations);
      }
      return result;
    });
    queue = next.catch(() => undefined);
    return next;
  };

  const reserve = async (
    requestHash: string,
    expiresAt: number,
    step: string,
    user?: string,
    keepAnswer = false
  ): Promise<Reservation> => {
    const id = stepID(step);

    await modify(operations => {
      const operation = operations[requestHash];
      if (operation?.response != null || operation?.steps[id]) throw new Error(ALREADY_DONE);
      if (operation?.user != null && user != null && operation.user !== user) {
        throw new Error(OTHER_USER);
      }
      if (operation == null && Object.keys(operations).length >= MAX_OPERATIONS) {
        throw new Error(TOO_MANY);
      }

      return {
        operations: {
          ...operations,
          [requestHash]: {
            user: operation?.user ?? user,
            expiresAt: Math.max(operation?.expiresAt ?? 0, expiresAt),
            steps: {...operation?.steps, [id]: true},
            ...(operation?.response != null ? {response: operation.response} : {}),
          },
        },
        result: undefined,
      };
    });

    let finished = false;
    const finish = (change: (operation: Operation) => Operation | null) => {
      if (finished) return Promise.resolve();
      finished = true;
      return modify(operations => {
        const operation = operations[requestHash];
        if (operation == null) return {operations, result: undefined};

        const next = {...operations};
        const changed = change(operation);
        if (changed == null) delete next[requestHash];
        else next[requestHash] = changed;
        return {operations: next, result: undefined};
      });
    };

    return {
      done: answer =>
        finish(operation =>
          keepAnswer && typeof answer === 'string' ? {...operation, response: answer} : operation
        ),
      release: () =>
        finish(operation => {
          const steps = {...operation.steps};
          delete steps[id];
          return Object.keys(steps).length === 0 && operation.response == null
            ? null
            : {...operation, steps};
        }),
    };
  };

  const responseOf = async (requestHash: string): Promise<string | null> =>
    modify(operations => ({operations, result: operations[requestHash]?.response ?? null}));

  return {reserve, responseOf};
};
