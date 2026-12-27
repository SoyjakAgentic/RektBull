/**
 * Snapshot: a DAO's open votes, for the Channel Poster's vote drafts. Read
 * from the hub's free GraphQL API; every call is counted (usage.track), and
 * cached for 5 minutes.
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const HUB = 'https://hub.snapshot.org/graphql';
const PROPOSAL_FIELDS = 'id title start end state space { id name }';

// The HTTP calls, on their own so tests can stand in for Snapshot.
const http = { post: (url, body, opts) => axios.post(url, body, opts) };

async function gql(query, variables) {
  const { data } = await track('snapshot', () => http.post(HUB, { query, variables }, { timeout: 12000 }));
  if (data?.errors?.length) throw new Error(`Snapshot: ${data.errors[0]?.message || 'unknown error'}`);
  return data?.data || {};
}

/** Active proposals in these spaces, soonest to close first. */
async function activeProposals(spaces) {
  if (!spaces.length) return [];
  const key = `snapshot:active:${[...spaces].sort().join(',')}`;
  return cached(key, 5 * 60, async () => {
    const d = await gql(`query ($s: [String]) {
      proposals(first: 100, where: { space_in: $s, state: "active" }, orderBy: "end", orderDirection: asc) { ${PROPOSAL_FIELDS} }
    }`, { s: spaces });
    return d.proposals || [];
  });
}

module.exports = { http, gql, activeProposals, HUB };
