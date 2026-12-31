# Contributing

The most wanted contribution is an endpoint you needed and didn't find.

```bash
npm ci
npm test
npm run types
```

- Each service is one file in `src/services/`. Add your operation to its table.
- Test it through the vendor's own SDK in `test/sdks.test.js` or `test/more-sdks.test.js`, not with `fetch`. That is how we know the shape is right.
- Match the real error for the common mistakes, and link to the vendor's docs in the pull request.
- If you support only part of a feature, return an error for the rest.
- No runtime dependencies.
