// One skills renderer owns its reads, dialogs and mutations until the market tab is disposed.
(function () {
  'use strict';
  var COPY = {
    'zh-CN': { add: '添加技能', loading: '正在加载技能…', empty: '暂无技能', official: '官方', company: '公司技能', mine: '我的',
      preinstalled: '预装', personal: '仅自己', myShare: '我分享的', remove: '删除', uninstall: '卸载', retry: '刷新列表', busy: '正在处理…', install: '安装', installedBadge: '已安装',
      overwrite: '已有同名技能“{name}”，要覆盖吗？', confirmDelete: '删除技能“{name}”？删除后 Claude 和 ChatGPT 都将无法使用。',
      installed: '已安装，开新对话后生效；飞书个人智能体请发 /new。', removed: '已移除技能。', failed: '操作尚未确认完成，请刷新列表后重试。', nameConflict: '你已有同名的个人技能，请先改名或删除后再安装',
      file: '请选择 .zip 或单个 SKILL.md 文件。', large: '技能文件不能超过 10 MB。', submit: '分享给公司', submitted: '已提交 IT 审批，自己的版本仍可使用。',
      pending: '待审批', approved: '已通过', rejected: '未通过', withdrawn: '已下架', superseded: '已被新版替代', withdrawnRemovable: '已下架，可移除', removeLink: '移除', withdraw: '下架', confirmWithdraw: '下架后所有安装者都将无法使用，要继续吗？',
      tryIt: '试一试', source: '数据来源：', author: '作者：', installs: ' 人已安装', semver: '版本号', unversioned: '未标注', autoPublished: '已自动审核通过并发布', autoBadge: '自动发布', manualReview: '已提交 IT 审批（未自动发布：{items}）', semverHint: '修正问题加最后一位，新增功能加中间一位', review: '审批', reviewTitle: '待我审批', title: '中文名', description: '一句话说明', example: '例句', cancel: '取消',
      disabled: '管理员尚未开放分享，添加的技能仅自己可用。', noticeFailed: '审批卡片未送达，请审批人从审批页重发。',
      resend: '重发结果通知', history: '审批记录', submitTitle: '分享技能', resultFailed: '作者通知未送达' },
    'en-US': { add: 'Add skill', loading: 'Loading skills…', empty: 'No skills yet', official: 'Official', company: 'Company skills', mine: 'Mine',
      preinstalled: 'Preinstalled', personal: 'Only you', myShare: 'Shared by me', remove: 'Delete', uninstall: 'Uninstall', retry: 'Refresh list', busy: 'Working…', install: 'Install', installedBadge: 'Installed',
      overwrite: 'A skill named “{name}” already exists. Replace it?', confirmDelete: 'Delete “{name}”? Claude and ChatGPT will no longer be able to use it.',
      installed: 'Start a new chat to use the skill. Send /new in your personal messaging agent.', removed: 'Skill removed.', failed: 'The operation is unconfirmed. Refresh the list before retrying.', nameConflict: 'You already have a personal skill with this name. Rename or delete it before installing.',
      file: 'Choose a .zip file or a single SKILL.md file.', large: 'Skill files must be 10 MB or smaller.', submit: 'Share with company', submitted: 'Submitted for IT review. Your copy remains available.',
      pending: 'Pending review', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn', superseded: 'Replaced by a newer version', withdrawnRemovable: 'Withdrawn, can be removed', removeLink: 'Remove', withdraw: 'Withdraw', confirmWithdraw: 'All installers will lose access. Continue?',
      tryIt: 'Try it', source: 'Source: ', author: 'Author: ', installs: ' installs', semver: 'Version', unversioned: 'Unversioned', autoPublished: 'Auto-reviewed and published', autoBadge: 'Auto-published', manualReview: 'Submitted for IT review (not auto-published: {items})', semverHint: 'Use the patch number for fixes and the minor number for new features', review: 'Review', reviewTitle: 'Awaiting my review', title: 'Display name', description: 'Short description', example: 'Example', cancel: 'Cancel',
      disabled: 'Sharing is not enabled. Added skills are available only to you.', noticeFailed: 'The review card was not delivered. Reviewers can resend it from the review page.',
      resend: 'Resend result', history: 'Review history', submitTitle: 'Share skill', resultFailed: 'Author notification failed' }
  };
  window.wpMarket.register('skills', function (host, context) {
    var copy = COPY[context.locale] || COPY['zh-CN'], controller = new AbortController(), disposed = false, busy = false, dialogs = [], sharingEnabled = false, latestMarket = null;
    function element(tag, className, text) { var node = document.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node; }
    var toolbar = element('div', 'wp-skills-toolbar'), add = element('button', 'wp-skills-add', copy.add);
    var loadSequence = 0;
    add.type = 'button'; var input = element('input', 'wp-skills-input'); input.type = 'file'; input.accept = '.zip,.md'; input.hidden = true;
    var status = element('p', 'wp-skills-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    var retry = element('button', 'wp-skills-retry', copy.retry); retry.type = 'button'; retry.hidden = true;
    var list = element('div', 'wp-skills-sections'); toolbar.append(add); host.append(toolbar, input, status, retry, list);
    function pending(value) { busy = value; host.querySelectorAll('button').forEach(function (button) { button.disabled = value; }); add.textContent = value ? copy.busy : copy.add; list.setAttribute('aria-busy', String(value)); }
    function message(text, error) { status.textContent = text; status.classList.toggle('wp-skills-error', !!error); retry.hidden = !error; status.setAttribute('role', error ? 'alert' : 'status'); }
    async function request(url, options) {
      var response = await fetch(url, Object.assign({ signal: controller.signal }, options)), value = await response.json();
      if (!response.ok || value.success === false) { var error = new Error(value.message || copy.failed); error.code = value.error; error.skillName = value.name; error.findings = value.findings; throw error; }
      return value;
    }
    function shared(body) { return request('/_wp/market/shared', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    async function action(work, success) {
      if (busy) return; pending(true); message(copy.busy);
      try { await work(); if (!disposed) await load(typeof success === 'function' ? success() : success); }
      catch (error) {
        if (!disposed) {
          if (error.findings && error.findings.length) {
            var findingLines = error.findings.map(function (finding) {
              var line = finding.line === undefined || finding.line === null ? '' : (context.locale === 'en-US' ? ' line ' + finding.line : ' 第 ' + finding.line + ' 行');
              return finding.file + line + (context.locale === 'en-US' ? ': ' : '：') + (finding.label || finding.rule || '');
            });
            message((error.message || copy.failed) + '\n' + findingLines.join('\n'), true);
          } else message(error.message || copy.failed, true);
        }
      }
      finally { if (!disposed) pending(false); }
    }
    function cardError(cardNode, text) {
      var previous = cardNode.querySelector && cardNode.querySelector('.wp-skills-error');
      if (previous) previous.textContent = text;
      else cardNode.appendChild(element('p', 'wp-skills-error', text));
    }
    function clearCardError(cardNode) {
      var previous = cardNode.querySelector && cardNode.querySelector('.wp-skills-error');
      if (previous) previous.remove();
    }
    function discard(node) {
      if (node.remove) node.remove();
      else node.hidden = true;
    }
    async function cardAction(cardNode, actionButton, work, success, apply) {
      if (busy) return; clearCardError(cardNode); pending(true); actionButton.disabled = true; actionButton.textContent = copy.busy; message(copy.busy);
      try {
        var result = await work();
        if (!disposed) { apply(result); message(success); void load(undefined, false).catch(function () {}); }
      } catch (error) {
        if (!disposed) { actionButton.disabled = false; actionButton.textContent = actionButton.dataset.label || copy.install; cardError(cardNode, error.message || copy.failed); message(error.message || copy.failed, true); }
      } finally { if (!disposed) pending(false); }
    }
    function button(card, label, callback, className) { var node = element('button', className || 'wp-skill-action', label); node.type = 'button'; node.addEventListener('click', callback); card.appendChild(node); return node; }
    function section(title) { var area = element('section', 'wp-skills-section'); area.appendChild(element('h2', 'wp-skills-heading', title)); var cards = element('div', 'wp-skills-list'); area.appendChild(cards); list.appendChild(area); return cards; }
    function card(area, skill, badge) {
      var node = element('article', 'wp-skill-card'); node.dataset.skill = skill.name || skill.id;
      var top = element('div', 'wp-skill-top'), badgeNode = element('span', 'wp-skill-badge', badge); top.append(element('h3', 'wp-skill-name', skill.displayName || skill.name), badgeNode);
      node._wpBadge = badgeNode;
      node.append(top, element('p', 'wp-skill-description', skill.displayDescription || skill.description));
      if (skill.source) {
        var source = element('p', 'wp-skill-source', copy.source), link = element('a', '', skill.source.name + (context.locale === 'en-US' ? ' (' : '（') + skill.source.url.replace(/^https:\/\/([^/?#]+).*$/, '$1') + (context.locale === 'en-US' ? ')' : '）'));
        link.href = skill.source.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; source.appendChild(link); node.appendChild(source);
      }
      area.appendChild(node); return node;
    }
    function remove(cardNode, skill) {
      var label = skill.withdrawn ? copy.removeLink : skill.shared ? copy.uninstall : copy.remove, removeButton;
      removeButton = button(cardNode, label, function () {
        if (!skill.withdrawn && !window.confirm(copy.confirmDelete.replace('{name}', skill.name))) return;
        void cardAction(cardNode, removeButton, function () { return request('/_wp/market/skills', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: skill.id }) }); }, copy.removed, function () { discard(cardNode); });
      }, 'wp-skill-delete');
      removeButton.dataset.label = label;
    }
    function semverValue(value) {
      return /^\d+\.\d+\.\d+$/.test(value || '') ? value : null;
    }
    function nextSemver(skill, market) {
      var rows = (market && market.mine || []).filter(function (row) { return row.name === skill.name && ['approved', 'pending', 'withdrawn'].indexOf(row.status) !== -1; });
      var versions = rows.map(function (row) { return semverValue(row.semver); }).filter(Boolean);
      if (!versions.length) return '1.0.0';
      var latest = versions.sort(function (a, b) { var ap = a.split('.').map(Number), bp = b.split('.').map(Number); return (bp[0] - ap[0]) || (bp[1] - ap[1]) || (bp[2] - ap[2]); })[0].split('.').map(Number);
      latest[2] += 1;
      return latest.join('.');
    }
    function versionLabel(skill) { return skill && semverValue(skill.semver) ? 'v' + skill.semver : copy.unversioned; }
    function statusLabel(status) { return copy[status] || status || ''; }
    function reasonsLabel(reasons) {
      return (reasons || []).map(function (reason) {
        if (reason.file) {
          var location = context.locale === 'en-US' ? reason.file + (reason.line === undefined || reason.line === null ? '' : ' line ' + reason.line) : reason.file + (reason.line === undefined || reason.line === null ? '' : ' 第 ' + reason.line + ' 行');
          return location + (reason.label || reason.rule ? (context.locale === 'en-US' ? ': ' : '：') + (reason.label || reason.rule) : '');
        }
        return reason.label || reason.rule || '';
      });
    }
    function appendVersion(node, skill) { node.appendChild(element('p', 'wp-skill-meta', copy.semver + ': ' + versionLabel(skill))); }
    var dauPeriod = 'last7d', dauView = 'awards';
    function leaderboard(dau) {
      var windows = dau && dau.windows, english = context.locale === 'en-US';
      var awards = dau && dau.awards && typeof dau.awards === 'object' ? dau.awards : null;
      var hasAwards = Boolean(awards);
      function active(items) {
        return (items || []).filter(function (item) { return item.prizePersonDays > 0; }).sort(function (a, b) {
          return b.prizePersonDays - a.prizePersonDays || (b.prizeUniqueUsers || 0) - (a.prizeUniqueUsers || 0) || a.name.localeCompare(b.name);
        });
      }
      function reasonFallback(reason, minUsers) {
        if (reason === 'preinstalled') return english ? 'Preinstalled' : '系统预装';
        if (reason === 'department') return english ? 'Excluded department' : '指定部门不参奖';
        if (reason === 'already_awarded') return english ? 'Previously awarded' : '往期已获奖';
        if (reason === 'below_min_users') return english ? 'Under ' + (minUsers || 3) + ' users' : '未满' + (minUsers || 3) + '人';
        return '';
      }
      var checkKeys = hasAwards ? ['thisWeek', 'lastWeek', 'today', 'last7d', 'last30d'] : ['today', 'last7d', 'last30d'];
      if (!hasAwards && (!windows || !checkKeys.some(function (key) {
        var period = windows[key] || {}; return active((period.eligible || []).concat(period.preinstalled || [])).length > 0;
      }))) return;
      var area = element('section', 'wp-skills-leaderboard'), head = element('div', 'wp-dau-head'), heading = element('div', 'wp-dau-heading');
      var titleRow = element('div', 'wp-dau-title-row'), titleNode = element('h2', 'wp-dau-title', english ? 'Top Active Skills' : '热门技能日活榜');
      var statusBadge = element('span', 'wp-awards-status'); statusBadge.hidden = true;
      var subtitle = element('p', 'wp-dau-sub'), tabs = element('div', 'wp-dau-tabs'), body = element('div', 'wp-dau-body'), tabButtons = [], viewButtons = [];
      tabs.setAttribute('aria-label', english ? 'Leaderboard period' : '日活榜时段');
      function metrics(item) { return item.prizePersonDays + (english ? ' person-days / ' : ' 人次 / ') + item.prizeUniqueUsers + (english ? ' people' : ' 人'); }
      var periodSpecs;
      if (hasAwards && windows && (windows.thisWeek || windows.lastWeek)) {
        periodSpecs = [
          ['thisWeek', english ? 'This week' : '本周（周一至今）'],
          ['lastWeek', english ? 'Last week' : '上周（周一~周日）'],
          ['today', english ? 'Today' : '今日'],
          ['last30d', english ? 'Last 30 days' : '近30天']
        ].filter(function (entry) { return Object.prototype.hasOwnProperty.call(windows, entry[0]); });
      } else {
        periodSpecs = [['last7d', english ? 'This week (7 days)' : '本周（近7天）'], ['today', english ? 'Today' : '今日'], ['last30d', english ? 'Last 30 days' : '近30天']];
      }
      if (periodSpecs.length && !periodSpecs.some(function (entry) { return entry[0] === dauPeriod; })) dauPeriod = periodSpecs[0][0];
      if (hasAwards) {
        var viewSwitch = element('div', 'wp-dau-views');
        viewSwitch.setAttribute('role', 'tablist');
        viewSwitch.setAttribute('aria-label', english ? 'Leaderboard views' : '榜单视图');
        [['awards', english ? 'Last Week Awards' : '上周奖金榜'], ['dau', english ? 'Top Active Skills' : '热门日活榜']].forEach(function (entry) {
          var vtab = button(viewSwitch, entry[1], function () { dauView = entry[0]; draw(); }, 'wp-dau-view-tab');
          vtab.dataset.view = entry[0];
          viewButtons.push(vtab);
        });
        area.appendChild(viewSwitch);
        titleRow.append(titleNode, statusBadge);
        heading.append(titleRow, subtitle);
      } else {
        heading.append(titleNode, subtitle);
      }
      head.append(heading, tabs); area.append(head, body); list.appendChild(area);
      function drawAwards() {
        var minUsers = typeof awards.minUniqueUsers === 'number' ? awards.minUniqueUsers : 3;
        var confirmed = awards.status === 'confirmed';
        titleNode.textContent = english ? 'Skill Launch Awards · Last Week' : '技能上架限时有奖 · 上周奖金榜';
        statusBadge.hidden = false;
        statusBadge.className = 'wp-awards-status ' + (confirmed ? 'wp-awards-status-confirmed' : 'wp-awards-status-preview');
        statusBadge.textContent = confirmed ? (english ? 'Confirmed' : '已确认定榜') : (english ? 'Pending confirmation' : '待确认公示');
        var periodLabel = (awards.period && (awards.period.label || (awards.period.start + ' ~ ' + awards.period.end))) || '';
        subtitle.textContent = (periodLabel ? (english ? 'Period: ' + periodLabel + ' · ' : '结算周期：' + periodLabel + ' · ') : '')
          + (english ? 'Excludes authors & scheduled tasks · min ' + minUsers + ' colleagues' : '剔除作者本人与定时任务 · 需满 ' + minUsers + ' 位同事使用');
        tabs.hidden = true;
        body.replaceChildren();
        var medals = english ? ['#1 Champion', '#2 Runner-up', '#3 Third'] : ['🥇 冠军 #1', '🥈 亚军 #2', '🥉 季军 #3'];
        var winners = Array.isArray(awards.winners) ? awards.winners : [];
        var podium = element('div', 'wp-dau-podium');
        for (var i = 0; i < 3; i++) {
          var w = winners[i];
          var cardNode = element('article', 'wp-dau-podium-card wp-dau-rank-' + (i + 1) + (w ? '' : ' wp-awards-empty-slot'));
          cardNode.appendChild(element('span', 'wp-dau-rank', medals[i]));
          if (w) {
            cardNode.append(
              element('h3', 'wp-dau-name', w.displayName || w.name),
              element('p', 'wp-dau-author', w.authorName || ''),
              element('p', 'wp-dau-count', w.prizePersonDays + (english ? ' person-days' : ' 人次')),
              element('p', 'wp-dau-users', w.prizeUniqueUsers + (english ? ' colleagues' : ' 位同事') + (typeof w.installs === 'number' ? (english ? ' · ' + w.installs + ' installs' : ' · ' + w.installs + ' 人已安装') : ''))
            );
          } else {
            cardNode.append(
              element('h3', 'wp-dau-name', english ? 'Slot #' + (i + 1) + ' open' : '第 ' + (i + 1) + ' 名空缺'),
              element('p', 'wp-dau-author', english ? 'Fewer than 3 eligible skills met the ' + minUsers + '-colleague threshold.' : '本期满足“至少 ' + minUsers + ' 位同事使用”且具备参奖资格的技能不足 3 个')
            );
          }
          podium.appendChild(cardNode);
        }
        body.appendChild(podium);
        var rules = Array.isArray(awards.rules) ? awards.rules : [];
        if (rules.length) {
          var rulesCard = element('section', 'wp-awards-rules-card');
          rulesCard.appendChild(element('h3', 'wp-awards-rules-title', english ? 'Award rules' : '评奖规则'));
          var rulesList = element('ul', 'wp-awards-rules');
          rules.forEach(function (rule) { rulesList.appendChild(element('li', '', rule)); });
          rulesCard.appendChild(rulesList);
          body.appendChild(rulesCard);
        }
        var runnerUps = Array.isArray(awards.runnerUps) ? awards.runnerUps : [];
        if (runnerUps.length) {
          var runnerSec = element('div', 'wp-awards-section wp-awards-runners');
          runnerSec.appendChild(element('h3', 'wp-awards-section-title', english ? 'Eligible runner-ups' : '顺延候补（符合参奖条件）'));
          var runnerList = element('div', 'wp-dau-list');
          runnerUps.forEach(function (item) {
            var row = element('div', 'wp-dau-row');
            row.append(element('span', 'wp-dau-rank', '#' + item.rank), element('span', 'wp-dau-name', item.displayName || item.name),
              element('span', 'wp-dau-author', item.authorName || ''), element('span', 'wp-dau-metrics', metrics(item)));
            runnerList.appendChild(row);
          });
          runnerSec.appendChild(runnerList);
          body.appendChild(runnerSec);
        }
        var excluded = Array.isArray(awards.excluded) ? awards.excluded : [];
        if (excluded.length) {
          var exclSec = element('div', 'wp-awards-section wp-awards-excluded');
          exclSec.appendChild(element('h3', 'wp-awards-section-title', english ? 'Ranked but excluded from awards' : '本期照常计入排名但不参与发奖'));
          function buildExcludedRow(item) {
            var row = element('div', 'wp-dau-row wp-awards-excluded-row');
            var rankLabel = typeof item.overallRank === 'number' && item.overallRank > 0 ? '#' + item.overallRank : (english ? 'Built-in' : '预装');
            var reasonText = item.reasonLabel || reasonFallback(item.reason, minUsers) || (english ? 'Excluded' : '不参奖');
            row.append(element('span', 'wp-dau-rank', rankLabel), element('span', 'wp-dau-name', item.displayName || item.name),
              element('span', 'wp-dau-author', item.authorName || ''), element('span', 'wp-dau-metrics', metrics(item)),
              element('span', 'wp-awards-badge', reasonText));
            return row;
          }
          var exclList = element('div', 'wp-dau-list');
          excluded.slice(0, 5).forEach(function (item) { exclList.appendChild(buildExcludedRow(item)); });
          exclSec.appendChild(exclList);
          if (excluded.length > 5) {
            var moreExcluded = excluded.slice(5);
            var moreDetails = element('details', 'wp-awards-details wp-awards-excluded-more');
            moreDetails.appendChild(element('summary', 'wp-awards-summary', english
              ? 'Show ' + moreExcluded.length + ' more excluded skills'
              : '展开其余 ' + moreExcluded.length + ' 项不参奖记录'));
            var moreList = element('div', 'wp-dau-list wp-awards-excluded-more-list');
            moreExcluded.forEach(function (item) { moreList.appendChild(buildExcludedRow(item)); });
            moreDetails.appendChild(moreList);
            exclSec.appendChild(moreDetails);
          }
          body.appendChild(exclSec);
        }
        var history = Array.isArray(awards.history) ? awards.history : [];
        var historyDetails = element('details', 'wp-awards-details');
        historyDetails.appendChild(element('summary', 'wp-awards-summary', history.length
          ? (english ? 'Past winners (' + history.length + ')' : '往期获奖记录（' + history.length + ' 期）')
          : (english ? 'Past winners' : '往期获奖记录')));
        var historyBody = element('div', 'wp-awards-fold-body');
        if (!history.length) {
          historyBody.appendChild(element('p', 'wp-dau-sub', english ? 'First award period. Confirmed winners will be archived here.' : '当前为首期核算，确认发奖后将在此归档历史记录'));
        } else {
          history.forEach(function (week) {
            var box = element('div', 'wp-awards-history-week');
            var hHead = element('div', 'wp-awards-history-head');
            hHead.appendChild(element('span', '', week.label || (week.start + ' ~ ' + week.end)));
            if (week.confirmedAt) hHead.appendChild(element('span', 'wp-awards-history-time', (english ? 'Confirmed: ' : '确认时间：') + week.confirmedAt));
            box.appendChild(hHead);
            var hList = element('div', 'wp-awards-history-list');
            (week.winners || []).forEach(function (w) {
              hList.appendChild(element('p', 'wp-dau-sub', (medals[w.rank - 1] || ('#' + w.rank)) + ' · ' + (w.displayName || w.name)
                + (w.authorName ? (english ? ' (' + w.authorName + ')' : '（' + w.authorName + '）') : '') + ' — ' + metrics(w)));
            });
            box.appendChild(hList);
            historyBody.appendChild(box);
          });
        }
        historyDetails.appendChild(historyBody);
        body.appendChild(historyDetails);
      }
      function drawDau() {
        titleNode.textContent = english ? 'Top Active Skills' : '热门技能日活榜';
        statusBadge.hidden = true;
        tabs.hidden = false;
        var period = (windows && windows[dauPeriod]) || {}, ranked = active(period.eligible).slice(0, 10), preinstalled = active(period.preinstalled);
        var minUsers = awards && typeof awards.minUniqueUsers === 'number' ? awards.minUniqueUsers : 3;
        subtitle.textContent = (period.start && period.end ? period.start + ' ~ ' + period.end + ' · ' : '') + (english ? 'Excludes authors and scheduled tasks' : '剔除作者本人与定时任务');
        tabButtons.forEach(function (tab) { var selected = tab.dataset.period === dauPeriod; tab.className = 'wp-dau-tab' + (selected ? ' wp-dau-tab-active' : ''); tab.setAttribute('aria-pressed', String(selected)); });
        body.replaceChildren();
        if (!ranked.length) body.appendChild(element('p', 'wp-dau-empty', english ? 'No colleague-created skill activity in this period.' : '该时段暂无同事共创技能调用记录'));
        else {
          var podium = element('div', 'wp-dau-podium');
          ranked.slice(0, 3).forEach(function (item, index) {
            var cardNode = element('article', 'wp-dau-podium-card wp-dau-rank-' + (index + 1));
            var tag = hasAwards ? (item.awardReasonLabel || reasonFallback(item.awardReason, minUsers) || item.awardTag || '') : '';
            cardNode.appendChild(element('span', 'wp-dau-rank', '#' + (index + 1)));
            if (tag) {
              var nameRow = element('div', 'wp-dau-name-row');
              nameRow.append(element('h3', 'wp-dau-name', item.displayName || item.name), element('span', 'wp-dau-reason-tag', tag));
              cardNode.appendChild(nameRow);
            } else {
              cardNode.appendChild(element('h3', 'wp-dau-name', item.displayName || item.name));
            }
            cardNode.append(element('p', 'wp-dau-author', item.authorName), element('p', 'wp-dau-count', item.prizePersonDays + (english ? ' person-days' : ' 人次')),
              element('p', 'wp-dau-users', item.prizeUniqueUsers + (english ? ' colleagues' : ' 位同事')));
            podium.appendChild(cardNode);
          });
          body.appendChild(podium);
          if (ranked.length > 3) {
            var rows = element('div', 'wp-dau-list');
            ranked.slice(3).forEach(function (item, index) {
              var row = element('div', 'wp-dau-row');
              var tag = hasAwards ? (item.awardReasonLabel || reasonFallback(item.awardReason, minUsers) || item.awardTag || '') : '';
              row.appendChild(element('span', 'wp-dau-rank', '#' + (index + 4)));
              if (tag) {
                var nameRow = element('div', 'wp-dau-name-row');
                nameRow.append(element('span', 'wp-dau-name', item.displayName || item.name), element('span', 'wp-dau-reason-tag', tag));
                row.appendChild(nameRow);
              } else {
                row.appendChild(element('span', 'wp-dau-name', item.displayName || item.name));
              }
              row.append(element('span', 'wp-dau-author', item.authorName), element('span', 'wp-dau-metrics', metrics(item)));
              rows.appendChild(row);
            });
            body.appendChild(rows);
          }
        }
        if (preinstalled.length) body.appendChild(element('p', 'wp-dau-preinstalled',
          (english ? 'Preinstalled skills (excluded from awards): ' : '预装技能单列（不占发奖名额）：') + preinstalled.map(function (item) { return (item.displayName || item.name) + ' ' + metrics(item); }).join(english ? '; ' : '；')));
        var dauRules = hasAwards && Array.isArray(awards.rules) ? awards.rules : [];
        if (dauRules.length) {
          var dauRulesDetails = element('details', 'wp-awards-details');
          dauRulesDetails.appendChild(element('summary', 'wp-awards-summary', english ? 'View award rules' : '查看评奖规则'));
          var dauRulesBody = element('div', 'wp-awards-fold-body');
          var dauRulesList = element('ul', 'wp-awards-rules');
          dauRules.forEach(function (rule) { dauRulesList.appendChild(element('li', '', rule)); });
          dauRulesBody.appendChild(dauRulesList);
          dauRulesDetails.appendChild(dauRulesBody);
          body.appendChild(dauRulesDetails);
        }
      }
      function draw() {
        viewButtons.forEach(function (vtab) {
          var selected = vtab.dataset.view === dauView;
          vtab.className = 'wp-dau-view-tab' + (selected ? ' wp-dau-view-tab-active' : '');
          vtab.setAttribute('aria-pressed', String(selected));
        });
        if (hasAwards && dauView === 'awards') drawAwards();
        else drawDau();
      }
      periodSpecs.forEach(function (entry) {
        var tab = button(tabs, entry[1], function () { dauPeriod = entry[0]; draw(); }, 'wp-dau-tab'); tab.dataset.period = entry[0]; tabButtons.push(tab);
      });
      draw();
    }
    function submit(skill, market) {
      if (busy) return;
      var dialog = element('dialog', 'wp-skill-dialog'), form = element('form', 'wp-skill-form');
      form.appendChild(element('h2', '', copy.submitTitle));
      [['displayName', copy.title, 80, skill.displayName || skill.name], ['description', copy.description, 300, (skill.displayDescription || skill.description || '').slice(0, 300)], ['example', copy.example, 500, ''], ['semver', copy.semver, 20, nextSemver(skill, market || latestMarket)]].forEach(function (entry) {
        var label = element('label', '', entry[1]), field = element('input', ''); field.type = 'text'; field.name = entry[0]; field.maxLength = entry[2]; field.required = true; field.value = entry[3]; label.appendChild(field); form.appendChild(label);
        if (entry[0] === 'semver') { field.pattern = '\\d+\\.\\d+\\.\\d+'; field.inputMode = 'decimal'; field.placeholder = '1.0.0'; field.setAttribute('pattern', '\\d+\\.\\d+\\.\\d+'); field.setAttribute('inputmode', 'decimal'); }
      });
      form.appendChild(element('p', 'wp-skill-hint', copy.semverHint));
      var tested = element('label', '', context.locale === 'en-US' ? 'I tested this skill in a new chat.' : '我已开新对话测试过这个技能。'), checkbox = element('input', ''); checkbox.type = 'checkbox'; checkbox.required = true; tested.prepend(checkbox); form.appendChild(tested);
      var save = element('button', '', copy.submit); save.type = 'submit'; form.appendChild(save);
      button(form, copy.cancel, function () { dialog.close(); });
      form.addEventListener('submit', function (event) {
        event.preventDefault(); var fields = new FormData(form); dialog.close();
        var successMessage = copy.submitted;
        void action(async function () {
          var result;
          try {
            result = await shared({ action: 'submit', name: skill.name, displayName: fields.get('displayName'), description: fields.get('description'), example: fields.get('example'), semver: fields.get('semver') });
          } catch (error) { throw error; }
          if (result.status === 'approved' && result.autoPublished) successMessage = copy.autoPublished + ' ' + versionLabel(result);
          else if (result.status === 'pending' && result.manualReasons && result.manualReasons.length) successMessage = copy.manualReview.replace('{items}', reasonsLabel(result.manualReasons).join(context.locale === 'en-US' ? '; ' : '；'));
          if (result.reviewNotice === 'failed') throw new Error(copy.submitted + ' ' + copy.noticeFailed);
        }, function () { return successMessage; });
      });
      dialog.addEventListener('close', function () { dialog.remove(); }); dialog.appendChild(form); host.appendChild(dialog); dialogs.push(dialog); dialog.showModal();
    }
    function render(personal, market) {
      latestMarket = market;
      sharingEnabled = market.submissionsEnabled;
      list.replaceChildren(); leaderboard(market.dau);
      var windowsObj = market.dau && market.dau.windows;
      var week = windowsObj && (windowsObj.last7d || windowsObj.thisWeek);
      var weekFromThisWeek = Boolean(windowsObj && !windowsObj.last7d && windowsObj.thisWeek);
      var weeklyUsage = new Map();
      if (week) (week.eligible || []).concat(week.preinstalled || []).forEach(function (item) { weeklyUsage.set(item.name, item.prizePersonDays); });
      var official = section(copy.official), company = section(copy.company), mine = section(copy.mine);
      // Preinstalled display names come from the Chinese translation table; English keeps the skill's own name and description.
      personal.filter(function (s) { return s.preinstalled; }).forEach(function (skill) {
        card(official, context.locale === 'en-US' ? { name: skill.name, description: skill.description, source: skill.source } : skill, copy.preinstalled);
      });
      (market.company || []).forEach(function (skill) {
        var authored = (market.mine || []).some(function (s) { return s.name === skill.name; }), superseded = skill.status === 'superseded' || (market.mine || []).some(function (s) { return s.name === skill.name && s.status === 'superseded'; });
        var personalConflict = personal.some(function (s) { return s.name === skill.name && !s.shared && !s.preinstalled; });
        var installed = personal.some(function (s) { return s.name === skill.name && s.shared; }), companyBadge = superseded ? statusLabel('superseded') : authored ? copy.myShare : installed ? copy.installedBadge : copy.company, node = card(company, skill, companyBadge);
        var usage = weeklyUsage.get(skill.name), usageLabel = usage > 0
          ? (context.locale === 'en-US'
            ? ' · ' + usage + (weekFromThisWeek ? ' active/wk' : ' active/7d')
            : ' · ' + (weekFromThisWeek ? '本周 ' : '近7天 ') + usage + ' 人次')
          : '';
        node.appendChild(element('p', 'wp-skill-meta', copy.author + skill.author + ' · ' + skill.installs + copy.installs + ' · ' + copy.semver + ': ' + versionLabel(skill) + usageLabel));
        if (personalConflict) node.appendChild(element('p', 'wp-skills-error', copy.nameConflict));
        if (!authored && !installed && !personalConflict) {
          var installButton;
          installButton = button(node, copy.install, function () {
            void cardAction(node, installButton, function () { return shared({ action: 'install', name: skill.name }); }, copy.installed, function () {
              node._wpBadge.textContent = copy.installedBadge; discard(installButton);
            });
          });
          installButton.dataset.label = copy.install;
        }
        if (skill.example) { node.appendChild(element('p', 'wp-skill-example', skill.example)); button(node, copy.tryIt, function () { window.wpMarket.tryExample(skill.example); }); }
        if (skill.canWithdraw) button(node, copy.withdraw, function () { if (window.confirm(copy.confirmWithdraw)) void action(function () { return shared({ action: 'withdraw', name: skill.name }); }, copy.withdrawn); });
      });
      personal.filter(function (s) { return !s.preinstalled; }).forEach(function (skill) {
        var row = (market.mine || []).filter(function (v) { return v.name === skill.name; }).sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })[0];
        var node = card(mine, skill, skill.withdrawn ? copy.withdrawnRemovable : row ? statusLabel(row.status) : skill.shared ? copy.installedBadge : copy.personal); remove(node, skill);
        appendVersion(node, row || skill);
        if (row?.reason) node.appendChild(element('p', 'wp-skill-reason', row.reason));
        if (row?.reviewNotice === 'failed' && row.status === 'pending') node.appendChild(element('p', 'wp-skills-error', copy.noticeFailed));
        if (!skill.shared && market.submissionsEnabled) button(node, copy.submit, function () { submit(skill, market); });
      });
      // Keep pending/rejected author versions visible even after the local copy was removed.
      (market.mine || []).filter(function (v) { return !personal.some(function (s) { return s.name === v.name; }); }).forEach(function (skill) { var node = card(mine, skill, statusLabel(skill.status)); appendVersion(node, skill); if (skill.reason) node.appendChild(element('p', '', skill.reason)); if (skill.manualReasons && skill.manualReasons.length) node.appendChild(element('p', 'wp-skill-reason', reasonsLabel(skill.manualReasons).join(context.locale === 'en-US' ? '; ' : '；'))); });
      if (!market.submissionsEnabled) mine.appendChild(element('p', 'wp-market-empty', copy.disabled));
      [official, company, mine].forEach(function (area) { if (!area.children.length) area.appendChild(element('p', 'wp-market-empty', copy.empty)); });
      if (market.isApprover) {
        var review = section(copy.reviewTitle);
        (market.pending || []).forEach(function (skill) { var node = card(review, skill, copy.pending); appendVersion(node, skill); if (skill.manualReasons && skill.manualReasons.length) node.appendChild(element('p', 'wp-skill-reason', reasonsLabel(skill.manualReasons).join(context.locale === 'en-US' ? '; ' : '；'))); var link = element('a', 'wp-skill-review', copy.review); link.href = '/_wp/market/shared/review?name=' + encodeURIComponent(skill.name) + '&version=' + encodeURIComponent(skill.version); node.appendChild(link); });
        var history = section(copy.history);
        (market.reviewed || []).forEach(function (skill) {
          var node = card(history, skill, statusLabel(skill.status)); appendVersion(node, skill); if (skill.autoPublished) node.appendChild(element('p', 'wp-skill-reason', copy.autoBadge)); if (skill.reason) node.appendChild(element('p', '', skill.reason));
          if (skill.authorNotice === 'failed') { node.appendChild(element('p', 'wp-skills-error', copy.resultFailed)); button(node, copy.resend, function () { void action(function () { return shared({ action: 'notify-author', name: skill.name, version: skill.version }); }, ''); }); }
        });
      }
    }
    async function load(success, announce) {
      var sequence = ++loadSequence;
      try {
        var results = await Promise.all([request('/_wp/market/skills'), request('/_wp/market/shared')]);
        if (!disposed && sequence === loadSequence) { render(results[0].skills, results[1]); if (announce !== false) message(success || ''); }
      } catch (error) {
        if (!disposed && sequence === loadSequence) throw error;
      }
    }
    function install(file, overwrite) { return request('/_wp/market/skills?filename=' + encodeURIComponent(file.name) + (overwrite ? '&overwrite=true' : ''), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }); }
    add.addEventListener('click', function () { if (!busy) input.click(); }); retry.addEventListener('click', function () { void action(function () {}, ''); });
    input.addEventListener('change', async function () {
      var file = input.files && input.files[0]; input.value = ''; if (!file || busy) return;
      if (!(/\.zip$/i.test(file.name) || file.name === 'SKILL.md')) { message(copy.file, true); return; }
      if (file.size > 10 * 1024 * 1024) { message(copy.large, true); return; }
      var installed;
      await action(async function () {
        try { installed = await install(file, false); }
        catch (error) { if (error.code !== 'exists') throw error; if (!window.confirm(copy.overwrite.replace('{name}', error.skillName))) return; installed = await install(file, true); }
      }, copy.installed);
      // Uploads and conversation sharing both submit an installed, self-testable copy through the same API.
      if (installed && sharingEnabled && !disposed) submit({ name: installed.name }, latestMarket);
    });
    message(copy.loading); void action(function () {}, '');
    return function () { disposed = true; controller.abort(); dialogs.forEach(function (dialog) { dialog.remove(); }); };
  });
})();
