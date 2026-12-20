// Package plan：Command Code 订阅套餐与「模型 → 最低可用套餐」的静态映射。
//
// 套餐顺序（权重）来自参考实现 @mars-sea/dsh-commandcode-provider@0.21.4：
//   go(0) < goat(1) < pro(2) < provider(3) < max(4)
// 各套餐的模型列表是超集链：Go ⊂ GOAT ⊂ Pro ⊂ Provider ⊂ Max。
// 该判断只用于「展示 / 提示可用模型」，服务端仍是最终裁决者（403 MODEL_NOT_IN_PLAN）。
package plan

import "strings"

// 套餐层级 key。
const (
	TierGo       = "go"
	TierGOAT     = "goat"
	TierPro      = "pro"
	TierProvider = "provider"
	TierMax      = "max"
	// TierHidden 是覆盖表专用值：从模型列表中隐藏该模型。
	TierHidden = "hidden"
)

// TierOrder 从低到高。
var TierOrder = []string{TierGo, TierGOAT, TierPro, TierProvider, TierMax}

var tierLabels = map[string]string{
	TierGo:       "Go",
	TierGOAT:     "GOAT",
	TierPro:      "Pro",
	TierProvider: "Provider",
	TierMax:      "Max",
}

// TierInfo 是给前端渲染用的套餐层级描述。
type TierInfo struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

// Tiers 返回按权重升序的套餐层级列表。
func Tiers() []TierInfo {
	out := make([]TierInfo, 0, len(TierOrder))
	for _, k := range TierOrder {
		out = append(out, TierInfo{Key: k, Label: tierLabels[k]})
	}
	return out
}

// Label 返回套餐层级的展示名；未知值原样返回（空则空）。
func Label(tier string) string {
	if l, ok := tierLabels[tier]; ok {
		return l
	}
	return tier
}

// Weight 返回套餐层级的权重；未知返回 false。
func Weight(tier string) (int, bool) {
	for i, k := range TierOrder {
		if k == tier {
			return i, true
		}
	}
	return 0, false
}

// TierForWeight 把权重映射回层级 key（越界返回空串）。
func TierForWeight(w int) string {
	if w < 0 || w >= len(TierOrder) {
		return ""
	}
	return TierOrder[w]
}

// Subscription 是一项订阅 planId 前缀对应的套餐信息。
type Subscription struct {
	ID             string `json:"-"`
	Name           string `json:"name"`
	MonthlyCredits int    `json:"monthlyCredits"`
	TierWeight     int    `json:"tierWeight"`
}

// subscriptionPlans 与参考实现的 KNOWN_SUBSCRIPTION_PLANS 一致。
var subscriptionPlans = map[string]Subscription{
	"individual-go":       {ID: "individual-go", Name: "Go", MonthlyCredits: 10, TierWeight: 0},
	"individual-go-v1":    {ID: "individual-go-v1", Name: "Go", MonthlyCredits: 10, TierWeight: 0},
	"individual-goat":     {ID: "individual-goat", Name: "GOAT", MonthlyCredits: 70, TierWeight: 1},
	"individual-pro":      {ID: "individual-pro", Name: "Pro", MonthlyCredits: 30, TierWeight: 2},
	"individual-pro-v1":   {ID: "individual-pro-v1", Name: "Pro", MonthlyCredits: 80, TierWeight: 2},
	"individual-provider": {ID: "individual-provider", Name: "Provider", MonthlyCredits: 15, TierWeight: 3},
	"individual-max":      {ID: "individual-max", Name: "Max", MonthlyCredits: 150, TierWeight: 4},
	"individual-ultra":    {ID: "individual-ultra", Name: "Ultra", MonthlyCredits: 300, TierWeight: 4},
	"teams-pro":           {ID: "teams-pro", Name: "Teams Pro", MonthlyCredits: 40, TierWeight: 2},
}

// subscriptionPrefixes 按长度降序（最长前缀优先，individual-pro-v1 胜过 individual-pro）。
var subscriptionPrefixes = []string{
	"individual-provider", "individual-ultra", "individual-goat", "individual-go-v1", "individual-pro-v1",
	"individual-max", "individual-pro", "individual-go", "teams-pro",
}

// SubscriptionInfo 按订阅 planId 前缀解析套餐；未知返回 false。
func SubscriptionInfo(planID string) (Subscription, bool) {
	norm := strings.ToLower(strings.TrimSpace(planID))
	norm = strings.ReplaceAll(norm, "_", "-")
	if norm == "" {
		return Subscription{}, false
	}
	for _, p := range subscriptionPrefixes {
		if strings.HasPrefix(norm, p) {
			s, ok := subscriptionPlans[p]
			return s, ok
		}
	}
	return Subscription{}, false
}

// NormalizeTier 校验并规范化用户输入的套餐值（允许 hidden）。
func NormalizeTier(v string) (string, bool) {
	s := strings.ToLower(strings.TrimSpace(v))
	if s == "" {
		return "", false
	}
	if s == TierHidden {
		return s, true
	}
	for _, k := range TierOrder {
		if k == s {
			return s, true
		}
	}
	return "", false
}

// IsFree 报告模型是否为当前零费率（免费）模型。
func IsFree(modelID string) bool { return freeModels[modelID] }

// ModelTier 返回模型的最低可用套餐。overrides 优先于内置快照。
//   - hidden=true 表示用户在覆盖表里隐藏了该模型；
//   - known=false 表示既不在快照里也没有覆盖（fail-open：所有套餐可用）。
func ModelTier(modelID string, overrides map[string]string) (tier string, known bool, hidden bool) {
	if overrides != nil {
		if v, ok := overrides[modelID]; ok {
			if n, ok2 := NormalizeTier(v); ok2 {
				if n == TierHidden {
					return "", false, true
				}
				return n, true, false
			}
		}
	}
	if t, ok := modelMinPlan[modelID]; ok {
		return t, true, false
	}
	return "", false, false
}

// Access 描述当前生效的套餐权限（用于计算模型是否可用）。
type Access struct {
	// Known=false 表示未识别到套餐（未绑定/接口失败/接口 404）：全部模型 fail-open 可见。
	Known bool
	// Weight 是套餐权重 0..4（仅 Known 时有效）。
	Weight int
	// OnDemand 表示账户仍有按需余额（已购+赠送 > 0），参考实现会放开全部模型。
	OnDemand bool
	// Overrides 是 modelPlanOverrides（模型 → 套餐 / hidden）。
	Overrides map[string]string
}

// Allowed 报告某个模型在给定套餐下是否应出现在可用列表里。
// 任何不确定因素都 fail-open（返回 true），与服务端最终裁决保持一致。
func (a Access) Allowed(modelID string) bool {
	tier, known, hidden := ModelTier(modelID, a.Overrides)
	if hidden {
		return false
	}
	if !a.Known || a.OnDemand {
		return true
	}
	if !known {
		return true
	}
	w, ok := Weight(tier)
	if !ok {
		return true
	}
	return w <= a.Weight
}

// KnownModelCount 返回内置快照里的模型数（诊断/测试用）。
func KnownModelCount() int { return len(modelMinPlan) }
