# ClinVar MCP server

ClinVar uses the NCBI E-utilities VCV format. Supply numeric variation IDs. Classification fields in the summary refer to germline classifications. You can set `NCBI_EMAIL` as your E-utilities contact.

## Local checks

Use Node.js 26 or later. Run `npm ci` and `npm test` to build the server and run offline tests over MCP stdio. Run `npm start` to start the server.
