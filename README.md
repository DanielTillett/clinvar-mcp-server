# ClinVar MCP server

Find variant records and review the classifications that submitters report.

Check the review status, condition and submission date. Set `NCBI_EMAIL` if you want to identify your E-utilities requests.

## Connect a client

Use Node.js 26 or later. Run these commands in the repository directory.

```sh
npm ci
npm test
```

Replace `/absolute/path/to` with the directory that contains your checkout. Add this entry to your client’s Model Context Protocol (MCP) configuration. The client starts the server over standard input and output.

```json
{
  "mcpServers": {
    "clinvar": {
      "command": "node",
      "args": [
        "/absolute/path/to/clinvar-mcp-server/build/index.js"
      ]
    }
  }
}
```

## Try a request

Select `clinvar_data` in your MCP client. Pass this JSON as the tool arguments.

```json
{
  "method": "search_variants",
  "query": "HBB",
  "retmax": 1
}
```

## Use with BioClaw

Set `CLINVAR_MCP_SERVER_PATH` in BioClaw’s `.env` to the absolute path of this checkout. Run `npm run test:genomics` from BioClaw to check the [whole suite](https://github.com/DanielTillett/bioclaw/blob/main/docs/servers.md). Prepare the other servers in the suite first.

## Operation reference

The server exposes 1 tool and 8 operations.

### `clinvar_data`

Pass one of these values in `method`. Use `tools/list` to check the input schema. Each row shows the other fields in one example request. A dash means the example used only `method`.

| Method | Example fields |
| --- | --- |
| `search_variants` | `query`, `retmax` |
| `get_variant_summary` | `id` |
| `search_by_gene` | `gene`, `retmax` |
| `search_by_condition` | `condition`, `retmax` |
| `search_by_significance` | `significance`, `retmax` |
| `get_variant_details` | `id` |
| `combined_search` | `gene`, `significance`, `retmax` |
| `get_gene_variants_summary` | `gene`, `limit` |

## Reading the results

ClinVar uses the NCBI E-utilities VCV format. Supply numeric variation IDs. Classification fields in the summary refer to germline classifications. You can set `NCBI_EMAIL` as your E-utilities contact.
