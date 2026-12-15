import standard from './rollup.config.mjs';
import modern from './rollup.modern.config.mjs';

// Both versions are test fixtures. Keep them outside the published dist/.
export default [standard, modern].map(config => ({
  ...config,
  input: config.input.replace(/index\.js$/, 'or3-lab.js'),
  output: {
    format: 'es',
    file: config.input.replace(/src\/index\.js$/, 'or3-lab.mjs'),
  },
}));
