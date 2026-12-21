While the board is down, the approval is written into the local outbox: approve as usual, then commit
with the paths. `rattorney sync` replays the approval once the service is back; the push stays refused
until the ledger entry is on the board.
