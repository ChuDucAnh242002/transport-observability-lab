export function applyCustomerPack(lab, pack, startedAt = lab.clock()) {
  const sample = lab.sample.bind(lab);
  lab.sample = (now) => {
    sample(now);
    const sampleIndex = Math.min(Math.floor((now - startedAt) / pack.intervalMs), pack.samples.length - 1);
    const observations = pack.samples[sampleIndex];
    for (const path of [pack.activePath, pack.backupPath]) {
      const values = observations[path.route];
      Object.assign(lab.site(pack.site).measurements[path.route], {
        available: values.available, utilization: values.utilization, loss: values.lossRatio, delayMs: values.delayMs,
      });
      Object.assign(lab.domainSample.links[path.link], {
        available: Number(values.available), utilization: values.utilization,
        loss_ratio: values.lossRatio, delay_ms: values.delayMs,
      });
    }
    lab.domainSample.links[pack.backupPath.link].capacity_mbps = observations.B.capacityMbps;
  };
}
