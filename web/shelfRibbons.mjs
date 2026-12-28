const LABEL = 34; // 一个名字大约占线长的百分之几

// 名字放不下就换到更低一行，书签的长杆不从别人的名字上穿过去。
export function placeRibbons(items) {
    const seen = new Set();
    const span = at => at > 60 ? [at - LABEL, at] : [at, at + LABEL];
    const placed = [];
    items.filter(p => !seen.has(p.name) && seen.add(p.name))
        .sort((a, b) => (a.at > 60) - (b.at > 60) || (a.at > 60 ? a.at - b.at : b.at - a.at))
        .forEach(p => {
            const [s, e] = span(p.at);
            const clash = lane => placed.some(q => {
                const [qs, qe] = span(q.at);
                if (q.lane === lane) return s < qe && qs < e;
                return q.lane < lane ? qs < p.at && p.at < qe : s < q.at && q.at < e;
            });
            let lane = 0;
            while (lane < items.length && clash(lane)) lane++;
            placed.push({ ...p, lane });
        });
    return placed.sort((a, b) => b.lane - a.lane);
}
