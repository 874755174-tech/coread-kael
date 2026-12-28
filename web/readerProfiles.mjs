import { AI_LIST_KEY, aiReader, isHuman, readerKey, validAiList, validName, UNASSIGNED } from '../lib/reader-names.mjs';

// Dark inks on the day papers, light inks on night papers. Highlights use a translucent wash.
export const inks = [
    ['藤紫', '#564594', '#c5b4ff'],
    ['松绿', '#006558', '#6de0c7'],
    ['琥珀', '#8d4706', '#ffbd77'],
    ['湖蓝', '#155787', '#8fceff'],
    ['苔青', '#44650f', '#b7dd78'],
    ['莓红', '#933d58', '#ffa2bc'],
];

export function resolveAuthor(from, human, list, dark) {
    const key = readerKey(from);
    const ink = (day, night) => dark ? night : day;
    const profile = (name, color, canDelete = false) =>
        ({ name, color, highlight: color + (dark ? '45' : '32'), canDelete });
    if (isHuman(from, human)) return profile(human, ink('#9a356d', '#ffaadf'), true);
    if (key === 'ai') {
        const single = list.length === 1;
        return profile(single ? list[0].name : '未署名', inks[single ? list[0].color : 0][dark ? 2 : 1]);
    }
    const match = list.find(entry => readerKey(entry.name) === key);
    if (match) return profile(match.name, inks[match.color][dark ? 2 : 1]);
    return profile(from?.trim() || '未知署名', ink('#51565d', '#c6c9ce'));
}

export function readProfiles(storage) {
    // 默认署名不再叫 human / AI：老库里存着的默认值也一并升级，设置里改过的名字保持不动
    const savedRaw = storage.getItem('coread-human-name')?.trim();
    const saved = savedRaw && savedRaw !== 'human' ? savedRaw : '';
    const human = validName(saved) && !['ai', UNASSIGNED].includes(readerKey(saved)) ? saved : 'Lily';
    const raw = storage.getItem(AI_LIST_KEY);
    if (raw) {
        try {
            const list = JSON.parse(raw);
            if (validAiList(list, human)) return { human, list };
        } catch {}
    }
    const legacyRaw = storage.getItem('coread-ai-name')?.trim();
    const legacy = legacyRaw && legacyRaw !== 'AI' ? legacyRaw : '汐';
    const list = [{ name: aiReader(legacy) && !isHuman(legacy, human) ? legacy : '汐', color: 0 }];
    if (!raw) { try { storage.setItem(AI_LIST_KEY, JSON.stringify(list)); } catch {} }
    return { human, list };
}

export function storeProfiles(storage, human, list) {
    storage.setItem(AI_LIST_KEY, JSON.stringify(list));
    storage.setItem('coread-human-name', human);
    storage.setItem('coread-ai-name', list[0].name);
}
