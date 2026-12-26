-- Yield/Earn and the governance assistant are gone (cleanup of the services outside trading), so are their tables
-- (009, 010, 012, 013). Pre-launch: nothing in them to keep.
DROP TABLE yield_auto_actions;
DROP TABLE yield_permissions;
DROP TABLE yield_moves;
DROP TABLE yield_risk_state;
DROP TABLE governance_votes;
DROP TABLE governance_spaces;
DROP TABLE governance_governors;
