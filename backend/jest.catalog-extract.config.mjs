import config from "./jest.config.js";

const catalogExtractConfig = {
  ...config,
  testMatch: ["<rootDir>/test/catalog-extract.docker-it.ts"],
};

export default catalogExtractConfig;
