import test from "node:test";
import assert from "node:assert/strict";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeHistory(symbol, currentOpen) {
  return Array.from({length:24},(_,index)=>{
    const open=(currentOpen-300)-(23-index)*300;
    const price=100+index;
    return {
      symbol,open_time:new Date(open*1000).toISOString(),
      close_time:new Date((open+300)*1000).toISOString(),
      open_price:price,high_price:price+1,low_price:price-1,
      close_price:price+0.5,volume:10,amount:1000
    };
  });
}

test("aborting active RAM history requests prevents HARSI writes and further contract claims", async () => {
  const controller=new AbortController();
  const gates=[];
  let writes=0;
  const store={async initialize(){},async persistHarsiRamBatch(){writes++;},async persistPriceFilterCandles(){writes++;}};
  const mexc={
    async getServerTimeMs(){return Date.parse("2026-01-01T12:05:00.000Z");},
    async getEligibleUsdtContracts(){throw new Error("supplied contracts should be used");},
    async getCandles(){
      const gate=deferred();gates.push(gate);await gate.promise;
      return [];
    }
  };
  const contracts=Array.from({length:12},(_,i)=>({symbol:`CANCEL${i}_USDT`,lastPrice:1}));
  const scan=runLocalHarsiScan({
    mexc,store,maxPrice:10,eligibleContracts:contracts,signal:controller.signal,
    timeframe:"Min5",workerCount:3,minWorkerCount:3,maxWorkerCount:3
  });
  for(let i=0;i<30&&gates.length<3;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(gates.length,3);
  controller.abort();
  for(const gate of gates)gate.resolve();
  await assert.rejects(scan,error=>error?.name==="AbortError");
  assert.equal(gates.length,3);
  assert.equal(writes,0);
});

test("SQLite rollback discards HARSI RAM rows from a cancelled scan", async () => {
  let open=false,pending=[],committed=[];
  const db={
    async query(){return {values:[]};},async execute(){},async run(){},
    async executeSet(ops){assert.ok(open);pending.push(...ops);},
    async beginTransaction(){assert.equal(open,false);open=true;pending=[];},
    async commitTransaction(){assert.ok(open);committed.push(...pending);pending=[];open=false;},
    async rollbackTransaction(){assert.ok(open);pending=[];open=false;}
  };
  const store=createLocalSqliteStore(db);
  await store.beginScanTransaction();
  const rows=Array.from({length:18},(_,i)=>{
    const time=new Date(Date.parse("2026-01-01T00:00:00.000Z")+i*300000).toISOString();
    return {open_time:time,close_time:new Date(Date.parse(time)+300000).toISOString(),
      rsi_open:50,rsi_high:55,rsi_low:45,rsi_close:52,
      ha_open:50,ha_high:55,ha_low:45,ha_close:52};
  });
  await store.persistHarsiRamBatch([{
    symbol:"ROLLBACK_USDT",timeframe:"Min5",rows
  }]);
  assert.ok(pending.some(op=>op.statement.includes("INSERT INTO mexc_harsi_ram")));
  await store.rollbackScanTransaction();
  assert.equal(open,false);
  assert.equal(pending.length,0);
  assert.equal(committed.length,0);
});


test("failed SQLite rollback keeps the scan transaction active until retry succeeds", async () => {
  let open=false;
  let beginCalls=0;
  let rollbackCalls=0;
  const db={
    async query(){return {values:[]};},async execute(){},async run(){},
    async executeSet(){assert.ok(open);},
    async beginTransaction(){assert.equal(open,false);beginCalls++;open=true;},
    async commitTransaction(){assert.ok(open);open=false;},
    async rollbackTransaction(){
      assert.ok(open);
      rollbackCalls++;
      if(rollbackCalls===1) throw new Error("simulated SQLite rollback failure");
      open=false;
    }
  };
  const store=createLocalSqliteStore(db);
  await store.beginScanTransaction();
  assert.equal(open,true);

  await assert.rejects(
    store.rollbackScanTransaction(),
    /simulated SQLite rollback failure/
  );
  assert.equal(open,true);

  await assert.rejects(
    store.beginScanTransaction(),
    /A scan transaction is already active/
  );
  assert.equal(beginCalls,1);

  await store.rollbackScanTransaction();
  assert.equal(open,false);
  assert.equal(rollbackCalls,2);

  await store.beginScanTransaction();
  assert.equal(open,true);
  assert.equal(beginCalls,2);
  await store.rollbackScanTransaction();
  assert.equal(open,false);
});
