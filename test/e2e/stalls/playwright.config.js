import config from "../playwright.config.js";

export default { ...config, testDir: ".", fullyParallel: true, workers: 9 };
