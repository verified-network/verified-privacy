// SPDX-License-Identifier: MIT
pragma solidity 0.6.0;
pragma experimental ABIEncoderV2;

import "@openzeppelin/contracts-ethereum-package/contracts/math/SafeMath.sol";

contract FHeap {
    using SafeMath for uint256;

    struct Order {
        uint256 orderId;
        uint256 price;
        uint256 amount;
    }

    Order[] public _orderbook;

    // adds order to heap and rebalances so largest price is at the root
    function insertBuyOrders(
        uint256 _orderId,
        uint256 _price,
        uint256 _amount
    ) public {
        _orderbook.push(
            Order({orderId: _orderId, price: _price, amount: _amount})
        );

        uint256 currentIndex = SafeMath.sub(_orderbook.length, 1);

        while (currentIndex > 0) {
            // 0 index parent formula = (currentIndex - 1) / 2
            uint256 parentIndex = SafeMath.div(
                SafeMath.sub(currentIndex, 1),
                2
            );

            if (
                _orderbook[parentIndex].price < _orderbook[currentIndex].price
            ) {
                Order memory temp = _orderbook[parentIndex];
                _orderbook[parentIndex] = _orderbook[currentIndex];
                _orderbook[currentIndex] = temp;

                currentIndex = parentIndex;
            } else {
                break;
            }
        }
    }

    // adds order to heap and rebalances so smallest price is at the root
    function insertSellOrders(
        uint256 _orderId,
        uint256 _price,
        uint256 _amount
    ) public {
        _orderbook.push(
            Order({orderId: _orderId, price: _price, amount: _amount})
        );

        uint256 currentIndex = SafeMath.sub(_orderbook.length, 1);
        while (currentIndex > 0) {
            // 0 index parent formula = (currentIndex - 1) / 2
            uint256 parentIndex = SafeMath.div(
                SafeMath.sub(currentIndex, 1),
                2
            );

            if (
                _orderbook[parentIndex].price > _orderbook[currentIndex].price
            ) {
                Order memory temp = _orderbook[parentIndex];
                _orderbook[parentIndex] = _orderbook[currentIndex];
                _orderbook[currentIndex] = temp;

                currentIndex = parentIndex;
            } else {
                break;
            }
        }
    }

    // deletes the root element(largest price), rebalances so new largest price is at the root and returns deleted root element
    function removeMax() public returns (Order memory) {
        require(_orderbook.length > 0, "Orderbook is empty");

        Order memory toReturn = _orderbook[0];

        _orderbook[0] = _orderbook[SafeMath.sub(_orderbook.length, 1)];
        _orderbook.pop();

        if (_orderbook.length > 1) {
            bubbleDownForMax(0);
        }

        return toReturn;
    }

    // deletes the root element(smallest price), rebalances so new smallest price is at the root and returns deleted root element
    function removeMin() public returns (Order memory) {
        require(_orderbook.length > 0, "Orderbook is empty");

        Order memory toReturn = _orderbook[0];

        _orderbook[0] = _orderbook[SafeMath.sub(_orderbook.length, 1)];
        _orderbook.pop();

        if (_orderbook.length > 1) {
            bubbleDownForMin(0);
        }

        return toReturn;
    }

    // rebalances from currentIndex down so largest price is at the root
    function bubbleDownForMax(uint256 currentIndex) internal {
        if (_orderbook.length <= 1) {
            return;
        }

        // 0 index left child = (2 * currentIndex) + 1
        while (
            SafeMath.add(SafeMath.mul(currentIndex, 2), 1) < _orderbook.length
        ) {
            uint256 leftChildIndex = SafeMath.add(
                SafeMath.mul(currentIndex, 2),
                1
            );
            uint256 rightChildIndex = SafeMath.add(leftChildIndex, 1);
            uint256 largestIndex = leftChildIndex;

            if (
                rightChildIndex < _orderbook.length &&
                _orderbook[leftChildIndex].price <
                _orderbook[rightChildIndex].price
            ) {
                // right child exists and is largest
                largestIndex = rightChildIndex;
            }

            if (
                _orderbook[currentIndex].price >= _orderbook[largestIndex].price
            ) {
                // current greater than largest
                break;
            }

            Order memory temporaryOrder = _orderbook[currentIndex];
            _orderbook[currentIndex] = _orderbook[largestIndex];
            _orderbook[largestIndex] = temporaryOrder;

            currentIndex = largestIndex;
        }
    }

    // rebalances from currentIndex down so smallest price is at the root
    function bubbleDownForMin(uint256 currentIndex) internal {
        if (_orderbook.length <= 1) {
            return;
        }

        // 0 index left child = (2 * currentIndex) + 1
        while (
            SafeMath.add(SafeMath.mul(currentIndex, 2), 1) < _orderbook.length
        ) {
            uint256 leftChildIndex = SafeMath.add(
                SafeMath.mul(currentIndex, 2),
                1
            );
            uint256 rightChildIndex = SafeMath.add(leftChildIndex, 1);
            uint256 smallestIndex = leftChildIndex;

            if (
                rightChildIndex < _orderbook.length &&
                _orderbook[leftChildIndex].price >
                _orderbook[rightChildIndex].price
            ) {
                // right child exists and is smallest
                smallestIndex = rightChildIndex;
            }

            if (
                _orderbook[currentIndex].price <=
                _orderbook[smallestIndex].price
            ) {
                // current lesser than smallest
                break;
            }

            Order memory temporaryOrder = _orderbook[currentIndex];
            _orderbook[currentIndex] = _orderbook[smallestIndex];
            _orderbook[smallestIndex] = temporaryOrder;

            currentIndex = smallestIndex;
        }
    }

    // returns all orders(orderbook)
    function getOrderbook() public view returns (Order[] memory) {
        return _orderbook;
    }

    // returns root order(smallest or largest)
    function getTop() public view returns (Order memory) {
        require(_orderbook.length > 0, "Orderbook is empty");
        return _orderbook[0];
    }
}
