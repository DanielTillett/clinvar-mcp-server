#!/usr/bin/env node
/**
 * ClinVar MCP Server
 * Single-tool server providing access to ClinVar variant data
 * via NCBI E-utilities API.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function txt(data) {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
}
function err(msg) {
    return {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
    };
}
// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------
const BASE_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const COMMON_PARAMS = {
    tool: 'nanoclaw',
    email: 'clinvar-mcp@nanoclaw.dev',
    retmode: 'json',
};
const api = axios.create({
    baseURL: BASE_URL,
    timeout: 30000,
    headers: {
        Accept: 'application/json',
        'User-Agent': 'ClinVar-MCP-Server/1.0.0',
    },
});
/**
 * Run an esearch query against the clinvar database.
 */
async function esearch(term, retmax = 20, retstart = 0) {
    const res = await api.get('/esearch.fcgi', {
        params: {
            ...COMMON_PARAMS,
            db: 'clinvar',
            term,
            retmax,
            retstart,
        },
    });
    return res.data.esearchresult;
}
/**
 * Run an esummary query against the clinvar database.
 */
async function esummary(ids) {
    const res = await api.get('/esummary.fcgi', {
        params: {
            ...COMMON_PARAMS,
            db: 'clinvar',
            id: ids.join(','),
        },
    });
    return res.data.result;
}
/**
 * Run an efetch query against the clinvar database (returns XML).
 * Parses key fields from the XML response.
 */
async function efetch(id) {
    const res = await api.get('/efetch.fcgi', {
        params: {
            tool: 'nanoclaw',
            email: 'clinvar-mcp@nanoclaw.dev',
            db: 'clinvar',
            id,
            rettype: 'variation',
            retmode: 'xml',
        },
        responseType: 'text',
    });
    return res.data;
}
/**
 * Extract key fields from ClinVar variation XML.
 * Simple regex-based extraction to avoid XML parser dependency.
 */
function parseVariationXml(xml) {
    const extract = (tag) => {
        const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`));
        return m ? m[1].trim() : null;
    };
    const extractAll = (tag) => {
        const matches = [];
        const re = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'g');
        let m;
        while ((m = re.exec(xml)) !== null)
            matches.push(m[1].trim());
        return matches;
    };
    const extractAttr = (tag, attr) => {
        const m = xml.match(new RegExp(`<${tag}[^>]*\\s${attr}="([^"]+)"`));
        return m ? m[1].trim() : null;
    };
    return {
        variation_id: extractAttr('VariationArchive', 'VariationID'),
        variation_name: extractAttr('VariationArchive', 'VariationName'),
        variation_type: extractAttr('VariationArchive', 'VariationType'),
        record_status: extractAttr('VariationArchive', 'RecordStatus'),
        species: extract('Species'),
        gene_symbols: extractAll('Symbol'),
        clinical_significances: extractAll('Description'),
        review_statuses: extractAll('ReviewStatus'),
        conditions: extractAll('Name'),
        chromosomal_locations: extractAll('SequenceLocation')
            .length > 0
            ? extractAll('SequenceLocation')
            : (() => {
                // Try extracting from attributes
                const locs = [];
                const re = /<SequenceLocation[^>]*Chr="([^"]*)"[^>]*start="([^"]*)"[^>]*stop="([^"]*)"[^>]*/g;
                let m;
                while ((m = re.exec(xml)) !== null) {
                    locs.push(`chr${m[1]}:${m[2]}-${m[3]}`);
                }
                return locs;
            })(),
        hgvs_expressions: extractAll('NucleotideExpression')
            .length > 0
            ? extractAll('NucleotideExpression')
            : (() => {
                const exprs = [];
                const re = /<NucleotideExpression[^>]*>[\s\S]*?<Expression>([^<]+)<\/Expression>/g;
                let m;
                while ((m = re.exec(xml)) !== null)
                    exprs.push(m[1].trim());
                return exprs;
            })(),
    };
}
// ---------------------------------------------------------------------------
// Method handlers
// ---------------------------------------------------------------------------
async function searchVariants(args) {
    const query = args.query;
    if (!query)
        return err('query is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(query, retmax, retstart);
    return txt({
        query,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
    });
}
async function getVariantSummary(args) {
    const ids = args.ids;
    const id = args.id;
    const idList = ids || (id ? [id] : null);
    if (!idList || idList.length === 0)
        return err('id or ids is required');
    if (idList.length > 50)
        return err('Maximum 50 IDs per request');
    const result = await esummary(idList);
    // Extract the uid list and variant records
    const uids = result.uids || [];
    const variants = uids.map((uid) => {
        const r = result[uid];
        return {
            uid,
            title: r?.title,
            variant_type: r?.obj_type,
            gene_sort: r?.gene_sort,
            clinical_significance: r?.clinical_significance?.description,
            review_status: r?.clinical_significance?.review_status,
            last_evaluated: r?.clinical_significance?.last_evaluated,
            variation_set: r?.variation_set,
            supporting_submissions: r?.supporting_submissions,
            protein_change: r?.protein_change,
        };
    });
    return txt({
        total: variants.length,
        variants,
    });
}
async function searchByGene(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${gene}[gene]`, retmax, retstart);
    return txt({
        gene,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
    });
}
async function searchByCondition(args) {
    const condition = args.condition;
    if (!condition)
        return err('condition is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${condition}[disease/phenotype]`, retmax, retstart);
    return txt({
        condition,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
    });
}
async function searchBySignificance(args) {
    const significance = args.significance;
    if (!significance)
        return err('significance is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${significance}[clinical significance]`, retmax, retstart);
    return txt({
        significance,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
    });
}
async function getVariantDetails(args) {
    const id = args.id;
    if (!id)
        return err('id is required');
    const xml = await efetch(id);
    const parsed = parseVariationXml(xml);
    return txt({
        id,
        ...parsed,
    });
}
async function combinedSearch(args) {
    const gene = args.gene;
    const condition = args.condition;
    const significance = args.significance;
    if (!gene && !condition && !significance)
        return err('At least one of gene, condition, or significance is required');
    const parts = [];
    if (gene)
        parts.push(`${gene}[gene]`);
    if (condition)
        parts.push(`${condition}[disease/phenotype]`);
    if (significance)
        parts.push(`${significance}[clinical significance]`);
    const query = parts.join(' AND ');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(query, retmax, retstart);
    return txt({
        query,
        filters: { gene, condition, significance },
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
    });
}
async function getGeneVariantsSummary(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const limit = args.limit || 10;
    const retmax = Math.min(limit, 50);
    // Step 1: Search for variants by gene
    const searchResult = await esearch(`${gene}[gene]`, retmax);
    const ids = searchResult.idlist;
    if (ids.length === 0) {
        return txt({
            gene,
            count: 0,
            message: `No ClinVar variants found for gene ${gene}`,
            variants: [],
        });
    }
    // Step 2: Get summaries for the found IDs
    const summaryResult = await esummary(ids);
    const uids = summaryResult.uids || [];
    const variants = uids.map((uid) => {
        const r = summaryResult[uid];
        return {
            uid,
            title: r?.title,
            variant_type: r?.obj_type,
            gene_sort: r?.gene_sort,
            clinical_significance: r?.clinical_significance?.description,
            review_status: r?.clinical_significance?.review_status,
            last_evaluated: r?.clinical_significance?.last_evaluated,
            protein_change: r?.protein_change,
        };
    });
    return txt({
        gene,
        total_count: parseInt(searchResult.count, 10),
        showing: variants.length,
        variants,
    });
}
// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const METHODS = [
    'search_variants',
    'get_variant_summary',
    'search_by_gene',
    'search_by_condition',
    'search_by_significance',
    'get_variant_details',
    'combined_search',
    'get_gene_variants_summary',
];
const server = new Server({ name: 'clinvar-server', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: 'clinvar_data',
            description: 'Query ClinVar for variant interpretations, clinical significance, gene-disease associations, and submission data via NCBI E-utilities. Choose a method and supply its parameters.',
            inputSchema: {
                type: 'object',
                properties: {
                    method: {
                        type: 'string',
                        enum: METHODS,
                        description: [
                            'search_variants - Free-text search for ClinVar variants, returns IDs and count',
                            'get_variant_summary - Get summary data for one or more variant IDs',
                            'search_by_gene - Search variants associated with a gene symbol',
                            'search_by_condition - Search variants associated with a disease/phenotype',
                            'search_by_significance - Search variants by clinical significance (e.g. pathogenic, benign)',
                            'get_variant_details - Get detailed variant record including HGVS, genomic location, submissions',
                            'combined_search - Search with multiple filters: gene + condition + significance',
                            'get_gene_variants_summary - Two-step: search by gene then return variant summaries',
                        ].join('\n'),
                    },
                    query: {
                        type: 'string',
                        description: 'Free-text search query for search_variants (e.g. "BRCA1 pathogenic", "NM_000059.4:c.68_69del").',
                    },
                    id: {
                        type: 'string',
                        description: 'ClinVar variant ID for get_variant_summary or get_variant_details.',
                    },
                    ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Array of ClinVar variant IDs for get_variant_summary (max 50).',
                    },
                    gene: {
                        type: 'string',
                        description: 'Gene symbol (e.g. BRCA1, TP53) for search_by_gene, combined_search, or get_gene_variants_summary.',
                    },
                    condition: {
                        type: 'string',
                        description: 'Disease or phenotype name for search_by_condition or combined_search (e.g. "Breast cancer", "Lynch syndrome").',
                    },
                    significance: {
                        type: 'string',
                        description: 'Clinical significance for search_by_significance or combined_search (e.g. "pathogenic", "likely benign", "uncertain significance").',
                    },
                    retmax: {
                        type: 'integer',
                        description: 'Maximum number of results to return from search (default: 20, max: 500).',
                    },
                    retstart: {
                        type: 'integer',
                        description: 'Offset for pagination in search results (default: 0).',
                    },
                    limit: {
                        type: 'integer',
                        description: 'Max variants to retrieve summaries for in get_gene_variants_summary (default: 10, max: 50).',
                    },
                },
                required: ['method'],
            },
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'clinvar_data') {
        return err(`Unknown tool: ${request.params.name}`);
    }
    const args = (request.params.arguments ?? {});
    const method = args.method;
    try {
        switch (method) {
            case 'search_variants':
                return await searchVariants(args);
            case 'get_variant_summary':
                return await getVariantSummary(args);
            case 'search_by_gene':
                return await searchByGene(args);
            case 'search_by_condition':
                return await searchByCondition(args);
            case 'search_by_significance':
                return await searchBySignificance(args);
            case 'get_variant_details':
                return await getVariantDetails(args);
            case 'combined_search':
                return await combinedSearch(args);
            case 'get_gene_variants_summary':
                return await getGeneVariantsSummary(args);
            default:
                return err(`Unknown method: ${method}. Valid: ${METHODS.join(', ')}`);
        }
    }
    catch (e) {
        const axErr = e;
        if (axErr.response) {
            return err(`NCBI API ${axErr.response.status}: ${axErr.response.statusText}`);
        }
        return err(e instanceof Error ? e.message : String(e));
    }
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('ClinVar MCP Server running on stdio');
}
main().catch((e) => {
    console.error('Server error:', e);
    process.exit(1);
});
