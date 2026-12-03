import { CredentialBroker } from "../harnesses/accounts/broker.js";
import { HarnessAccounts } from "../harnesses/accounts/store.js";
import { Database } from "../storage/database.js";
import { seedPeople } from "./fakes.js";

/** An in-memory directory with these people, their harness accounts and the credential broker, for tests. */
export function testAccounts(people: string[]): {
  cluster: Database;
  accounts: HarnessAccounts;
  broker: CredentialBroker;
} {
  const cluster = Database.openMemory("cluster");
  seedPeople(cluster, people);
  const accounts = new HarnessAccounts(cluster, Buffer.alloc(32, 5));
  return { cluster, accounts, broker: new CredentialBroker({ accounts }) };
}
