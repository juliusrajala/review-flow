const server = require('./src/reviewServer.ts');

if (require.main === module) server.stdio(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = server;
