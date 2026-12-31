# Your own services

A service is an object with five functions. Everything else (faults, chaos, limits, the call log, duplicates, snapshots, the dashboard) comes from MockSaaS.

```js
import { ApiError, startMocksaas } from 'mocksaas';

const courier = {
  // Which requests are yours. Yours are asked before the built-in services.
  claims: (path) => path[0] === 'courier',

  // Starting data. Whatever you return is mock.state.courier.
  seed: ({ parcels = [] }) => ({ parcels }),

  // Returns the operation and how to run it, or null if you don't support it.
  route({ method, path, query, body, headers }, { state, id }) {
    if (method !== 'POST' || path[1] !== 'parcels') return null;
    return {
      operation: 'parcels.create',
      run() {
        if (!body.to) throw new ApiError(422, 'to is required');
        const parcel = { id: id('par_'), ...body };
        state.courier.parcels.push(parcel);
        return { status: 201, body: parcel };
      },
    };
  },

  // How this API reports errors. Also used for injected faults.
  failure: (error) => ({ status: error.status, body: { problem: error.message } }),

  // What it says when there is no Authorization or x-api-key header.
  unauthenticated: () => new ApiError(401, 'API key required'),
};

const mock = await startMocksaas({ services: { courier }, seed: { courier: { parcels: [] } } });
mock.fault({ on: 'courier parcels.create', lostReply: true });
```

## Keep in mind

- **Do the work in `run`, not in `route`.** Faults are decided between the two.
- **Use `id(prefix)`** instead of random ids, so runs are the same every time.
- **Operation names decide what counts as a write.** Anything that isn't a GET counts, unless its name ends in a reading word such as `.list`, `.get` or `.search`. Names ending in `.update` or `.delete` are never reported as duplicates, because repeating them changes nothing.
- **Check every field you accept.** A mock that accepts a misspelled field hides the bug you wrote it to find.
